/**
 * A bridge from models and collections to TC39 Signals, for renderers that
 * track what a template reads, such as Lit with `@lit-labs/signals`.
 *
 * Skeletor imports no signals library. The app passes in the `Signal` its
 * renderer uses, because a signal made by one copy of a signals library is
 * invisible to a watcher from another: nothing throws, the view just never
 * updates.
 */
import type { Collection } from './collection';
import type { Model } from './model';

/**
 * @public
 * What the bridge needs of a signals library: the `Signal` exported by
 * `@lit-labs/signals` or `signal-polyfill`, or the built-in one.
 */
export interface SignalNamespace {
  State: new (initialValue: any) => { get(): any; set(value: any): void };
  Computed: new (computation: () => any) => { get(): any };
}

/**
 * @public
 * A signal that can be read but not written. It is a `Computed` of the
 * `Signal` passed to `createSignals`, so whatever accepts those accepts it.
 *
 * TypeScript can't apply that generic `Computed` class to `T`, so the type is
 * the class's own instance type with a `get()` that returns `T` put first.
 */
export type ReadonlySignal<T, S extends SignalNamespace = SignalNamespace> = { get(): T } & InstanceType<S['Computed']>;

/**
 * @public
 * The type of the attribute `K` of the model `M`, or `unknown` where the
 * model's attribute type doesn't name it (a computed property, for example).
 */
export type AttributeType<M, K> =
  M extends Model<infer A> ? (string extends keyof A ? unknown : K extends keyof A ? A[K] : unknown) : unknown;

/**
 * @public
 * The functions `createSignals` returns.
 */
export interface Signals<S extends SignalNamespace = SignalNamespace> {
  /**
   * A signal holding one attribute or computed property of a model. It is
   * current after every `set`, silent or not, and changes only when its own
   * key does. The same model and key always give the same signal.
   */
  attrSignal<M extends Model<any>, K extends string>(model: M, key: K): ReadonlySignal<AttributeType<M, K>, S>;

  /**
   * A signal holding a snapshot array of a collection's models, in
   * collection order. The snapshot is a new array after every change to the
   * models or their order, silent or not. It doesn't change when a member's
   * attributes do: read `attrSignal` on the member for that. The same
   * collection always gives the same signal.
   */
  collectionSignal<M extends Model<any>>(collection: Collection<M>): ReadonlySignal<M[], S>;
}

/** The signals made so far, by the `Signal` they were made with. */
const bridges = new WeakMap<SignalNamespace, Signals<any>>();

/**
 * @public
 * Returns the functions that turn models and collections into signals, made
 * with the given `Signal`. Pass the one your renderer uses:
 *
 *     import { Signal } from '@lit-labs/signals';
 *     export const { attrSignal, collectionSignal } = createSignals(Signal);
 *
 * Calling it again with the same `Signal` returns the same functions.
 *
 * Signals are for rendering. They follow `write` and `remodel`, so they are
 * also current after silent changes. Side effects belong in event listeners,
 * which honour `silent`.
 */
export function createSignals<S extends SignalNamespace>(Signal: S): Signals<S> {
  let bridge = bridges.get(Signal);
  if (!bridge) bridges.set(Signal, (bridge = makeSignals(Signal)));
  return bridge;
}

function makeSignals<S extends SignalNamespace>(Signal: S): Signals<S> {
  type State = InstanceType<S['State']>;
  type Computed = InstanceType<S['Computed']>;

  /** Hide a state behind a signal that can only be read. */
  const readonly = (state: State): Computed => new Signal.Computed(() => state.get()) as Computed;

  // Keyed weakly by their owner, which also holds the only listener, so that
  // the signals go when the model or collection does.
  const attrSignals = new WeakMap<Model<any>, Map<string, { state: State; signal: Computed }>>();
  const collectionSignals = new WeakMap<Collection<any>, Computed>();

  function attrSignal(model: Model<any>, key: string) {
    let signals = attrSignals.get(model);
    if (!signals) {
      const made = (signals = new Map());
      attrSignals.set(model, made);
      // One listener serves all of the model's signals.
      model.on('write', (_model: Model<any>, changes: string[]) => {
        for (const changed of changes) made.get(changed)?.state.set(model.get(changed));
      });
    }
    let entry = signals.get(key);
    if (!entry) {
      const state = new Signal.State(model.get(key)) as State;
      signals.set(key, (entry = { state, signal: readonly(state) }));
    }
    return entry.signal;
  }

  function collectionSignal(collection: Collection<any>) {
    let signal = collectionSignals.get(collection);
    if (!signal) {
      // `remodel` only bumps a counter. The snapshot is built when somebody
      // reads it, so that many changes between two reads cost one copy.
      let count = 0;
      const version = new Signal.State(count);
      collection.on('remodel', () => version.set(++count));
      signal = new Signal.Computed(() => {
        version.get();
        return [...collection.models];
      }) as Computed;
      collectionSignals.set(collection, signal);
    }
    return signal;
  }

  return { attrSignal, collectionSignal } as Signals<S>;
}
