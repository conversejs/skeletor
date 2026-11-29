import {
  bridgeSyncToPromise,
  getResolveablePromise,
  getStorage,
  getSyncMethod,
  urlError,
  warnBrowserStorageDeprecation,
  wrapError,
} from './helpers';
import { scheduleAutoSave, cancelAutoSave, awaitInFlightSaves, ensureUnloadListener } from './autosync';
import clone from 'lodash-es/clone';
import defaults from 'lodash-es/defaults';
import defer from 'lodash-es/defer';
import has from 'lodash-es/has';
import invert from 'lodash-es/invert';
import isEmpty from 'lodash-es/isEmpty';
import isEqual from 'lodash-es/isEqual';
import isMatch from 'lodash-es/isMatch';
import omit from 'lodash-es/omit';
import pick from 'lodash-es/pick';
import result from 'lodash-es/result';
import uniqueId from 'lodash-es/uniqueId';
import { EventEmitterObject } from './eventemitter';
import PersistentStorage from './storage';

// Import types
import type { Collection } from './collection';
import {
  ComputedProperties,
  ComputedProperty,
  EventCallback,
  ModelAttributes,
  ObjectWithId,
  SyncOperation,
  ModelOptions,
  Options,
} from './types';

/**
 * Per-instance state that is private to this module.
 *
 * It lives in a WeakMap rather than in ES `#private` fields so that the
 * published declarations carry no private members. TypeScript 6 refuses to
 * emit an anonymous class type whose base has private members (TS4094), and
 * that is exactly what the usual mixin pattern (`class extends Base`) over
 * `Model` produces in consumers such as Converse.
 */
type ModelInternals = {
  state: 'constructing' | 'hydrating' | 'ready';
  computedCache?: Record<string, any>;
  computedDefs?: ComputedProperties<any>;
};

const INTERNALS = new WeakMap<Model<any>, ModelInternals>();

function internals(model: Model<any>): ModelInternals {
  let priv = INTERNALS.get(model);
  if (!priv) {
    priv = { state: 'constructing' };
    INTERNALS.set(model, priv);
  }
  return priv;
}

/** Load the model from storage, marking it ready whether or not the read succeeds. */
async function hydrate(model: Model<any>, priv: ModelInternals): Promise<void> {
  ensureUnloadListener(PersistentStorage);
  try {
    await model.fetch({ fromStorage: true, promise: true });
  } finally {
    priv.state = 'ready';
  }
}

/** Evaluate the model's declared computed properties once, seeding the cache. */
function initComputed(model: Model<any>, priv: ModelInternals): void {
  const defs = result(model, 'computed') as ComputedProperties<any>;
  if (!defs || isEmpty(defs)) return;
  priv.computedDefs = defs;
  priv.computedCache = Object.create(null);
  for (const [key, def] of Object.entries(defs)) {
    priv.computedCache[key] = def.fn(model);
  }
}

/**
 * Recompute one computed property, and return whether its value changed.
 * Fires no events: `set` reports it with the attributes it depends on.
 */
function updateComputed(model: Model<any>, priv: ModelInternals, key: string, def: ComputedProperty<any>): boolean {
  const newVal = def.fn(model);
  if (isEqual(priv.computedCache[key], newVal)) return false;
  priv.computedCache[key] = newVal;
  return true;
}

/**
 * @public
 * **Models** are the basic data object in the framework --
 * frequently representing a row in a table in a database on your server.
 * A discrete chunk of data and a bunch of useful, related methods for
 * performing computations and transformations on that data.
 */
export class Model<T extends ModelAttributes = ModelAttributes> extends EventEmitterObject {
  _storage?: PersistentStorage;
  _changing = false;
  _pending: boolean | ModelOptions = false;
  _previousAttributes?: T;
  _url: string = '';
  _urlRoot: string;
  attrs: T;
  attributes: T;
  changed: Partial<T> = Object.create(null);
  cid: string;
  collection?: Collection;
  id: string | number;
  hydrated?: Promise<void>;
  validationError: string | number | null = null;

  /**
   * Create a new model with the specified attributes. A client id (`cid`)
   * is automatically generated and assigned for you.
   */
  constructor(attributes?: Partial<T>, options?: ModelOptions) {
    super();
    const priv = internals(this);
    let attrs: Partial<T> = attributes || ({} as Partial<T>);
    options = options || {};

    this.preinitialize.apply(this, arguments as any);
    this.cid = uniqueId(this.cidPrefix);
    // Without a prototype, so that attributes such as `constructor` or
    // `__proto__` are stored and read as attributes, not inherited members.
    this.attributes = Object.create(null);

    if (options.collection) this.collection = options.collection;
    if (options.parse) attrs = this.parse(attrs, options) || ({} as Partial<T>);

    const default_attrs = result(this, 'defaults');
    attrs = defaults(Object.assign(Object.create(null), default_attrs, attrs), default_attrs);

    this.set(attrs, options);

    initComputed(this, priv);

    this.attrs = new Proxy(this.attributes as T, {
      get: (_target, key) => {
        const cache = priv.computedCache;
        if (typeof key !== 'symbol' && cache && (key as string) in cache) {
          return cache[key as string];
        }
        return (this.attributes as any)[key];
      },
      set: (_target, key, value) => {
        this.set(key as string, value);
        return true;
      },
    });

    this.initialize.apply(this, arguments as any);

    // Reset changed after initial set
    this.changed = Object.create(null);

    // When autoSync is on, `hydrated` is always a Promise so callers can
    // uniformly `await model.hydrated`. It only hydrates from storage when
    // there's something to load (storage configured and the model isn't new);
    // otherwise it's already ready and resolves immediately.
    if (this.autoSync) {
      if (getStorage(this) && !this.isNew()) {
        priv.state = 'hydrating';
        this.hydrated = hydrate(this, priv);
      } else {
        priv.state = 'ready';
        this.hydrated = Promise.resolve();
      }
    } else {
      priv.state = 'ready';
    }
  }

  /**
   * The canonical storage accessor. Set to a `PersistentStorage` instance
   * to enable local persistence for this model.
   */
  get storage(): PersistentStorage | undefined {
    return this._storage;
  }

  set storage(s: PersistentStorage) {
    this._storage = s;
    PersistentStorage.register(s);
  }

  /**
   * @deprecated Use `storage` instead.
   */
  get browserStorage(): PersistentStorage | undefined {
    return this._storage;
  }

  set browserStorage(s: PersistentStorage) {
    warnBrowserStorageDeprecation(this);
    this.storage = s;
  }

  /**
   * Override to enable automatic persistence. When true, any `set()` call
   * that changes attributes will schedule a debounced save to `storage`, and
   * the model will auto-hydrate from storage on construction.
   */
  get autoSync(): boolean {
    return false;
  }

  /**
   * Debounce delay (ms) for auto-save writes. Override to tune.
   */
  get autoSyncDelay(): number {
    return 100;
  }

  /**
   * The default name for the JSON `id` attribute is `"id"`. MongoDB and
   * CouchDB users may want to set this to `"_id"` (by overriding this getter
   * in a subclass).
   */
  get idAttribute(): string {
    return 'id';
  }

  /**
   * The prefix is used to create the client id which is used to identify models locally.
   * You may want to override this if you're experiencing name clashes with model ids.
   */
  get cidPrefix(): string {
    return 'c';
  }

  /**
   * preinitialize is an empty function by default. You can override it with a function
   * or object.  preinitialize will run before any instantiation logic is run in the Model.
   */
  preinitialize(...args: any[]): void {}

  /**
   * Initialize is an empty function by default. Override it with your own
   * initialization logic.
   */
  initialize(attrs?: Partial<T>, options?: ModelOptions): void {}

  validate(attrs: Partial<T> | ObjectWithId, options?: ModelOptions): string | number | null | void {
    return null;
  }

  /**
   * Return a hash of defaults for the model's attributes.
   */
  defaults(): Partial<T> {
    return {} as Partial<T>;
  }

  /**
   * Declare computed properties. Override in subclasses to define properties
   * that derive their value from other attributes. Each entry specifies the
   * attribute keys it depends on (`deps`) and a function (`fn`) that receives
   * the model and returns the computed value. The value is cached and
   * recalculated automatically when any dep changes, firing a `change:key`
   * event.
   */
  get computed(): ComputedProperties<this> {
    return {};
  }

  /**
   * Return a copy of the model's `attributes` object.
   */
  toJSON(): T {
    return clone(this.attributes);
  }

  /**
   * Override this if you need custom syncing semantics for *this* particular model.
   */
  sync(method: SyncOperation, model: Model<any>, options: Options): any {
    return getSyncMethod(model)(method, model, options);
  }

  /**
   * Get the value of an attribute, or a computed property.
   */
  get<K extends keyof T>(attr: K): T[K] {
    const cache = internals(this).computedCache;
    if (cache && (attr as string) in cache) {
      return cache[attr as string];
    }
    return this.attributes[attr];
  }

  keys(): string[] {
    return Object.keys(this.attributes);
  }

  values(): T[keyof T][] {
    return Object.values(this.attributes);
  }

  pairs(): [keyof T, T[keyof T]][] {
    return this.entries();
  }

  entries(): [keyof T, T[keyof T]][] {
    return Object.entries(this.attributes) as [keyof T, T[keyof T]][];
  }

  invert(): Record<string, keyof T> {
    return invert(this.attributes);
  }

  pick<K extends keyof T>(...args: K[]): Pick<T, K> {
    if (args.length === 1 && Array.isArray(args[0])) {
      args = args[0] as K[];
    }
    return pick(this.attributes, args) as Pick<T, K>;
  }

  omit<K extends keyof T>(...args: K[]): Omit<T, K> {
    if (args.length === 1 && Array.isArray(args[0])) {
      args = args[0] as K[];
    }
    return omit(this.attributes, args) as Omit<T, K>;
  }

  isEmpty(): boolean {
    return isEmpty(this.attributes);
  }

  /**
   * Returns `true` if the attribute contains a value that is not null
   * or undefined.
   */
  has(attr: keyof T): boolean {
    return this.get(attr) != null;
  }

  /**
   * Returns `true` if the model's attributes satisfy `attrs`.
   *
   * An attributes object is compared with lodash's `isMatch`: a partial, deep
   * comparison, so `{ form: { type: 'hidden' } }` matches a `form` attribute
   * that has `type: 'hidden'` alongside other keys. A function is called with
   * the attributes and its result coerced to a boolean.
   *
   * To scan a collection, prefer `Collection#find`, `filter` or `where`. They
   * build their matcher once per scan instead of once per model.
   */
  matches(attrs: Partial<T> | ((attrs: T) => any)): boolean {
    if (typeof attrs === 'function') return !!attrs(this.attributes);
    return isMatch(this.attributes, attrs);
  }

  /**
   * Set a hash of model attributes on the object, firing `"change"`. This is
   * the core primitive operation of a model, updating the data and notifying
   * anyone who needs to know about the change in state. The heart of the beast.
   *
   * Before any `change` event, and also when `silent` is set, `set` fires
   * `"write"` with `(model, changes, options)`, where `changes` names the
   * attributes whose values changed. `silent` only silences the `change`
   * events, which are for side effects such as sending or saving. `write` is
   * for state that must mirror the model, such as indexes and signals.
   *
   * `write` listeners run in no set order, so one may run before the model's
   * collections have refiled it, and see their `get` and indexes still stale.
   * By the time the `change` events fire, they are current.
   */
  set(key: string | Partial<T> | ObjectWithId, val?: any, options?: ModelOptions): this {
    if (key == null) return this;

    // Handle both `"key", value` and `{key: value}` -style arguments.
    let attrs: Partial<T> | ObjectWithId;
    if (typeof key === 'object') {
      attrs = key;
      options = val;
    } else {
      attrs = {} as Partial<T>;
      attrs[key as keyof T] = val;
    }

    options = options || {};
    const priv = internals(this);

    // Guard must come after arg normalization: when called as set(obj, opts),
    // fromStorage lives in `val` (second arg), not `options` (third arg).
    if (this.autoSync && priv.state === 'hydrating' && !options.fromStorage) {
      throw new Error(
        `Skeletor: set() called on an autoSync model before hydration resolved. Await model.hydrated first.`,
      );
    }

    // Run validation.
    if (!this._validate(attrs, options)) return null;

    // Extract attributes and options.
    const unset = options.unset;
    const silent = options.silent;
    const changes = [];
    const changing = this._changing;
    this._changing = true;

    if (!changing) {
      this._previousAttributes = Object.assign(Object.create(null), this.attributes);
      this.changed = Object.create(null);
    }

    const current = this.attributes;
    const changed = this.changed;
    const prev = this._previousAttributes;

    // For each `set` attribute, update or delete the current value.
    for (const attr in attrs) {
      val = attrs[attr as keyof (T | ObjectWithId)];
      if (!isEqual(current[attr as keyof T], val)) changes.push(attr);
      if (!isEqual(prev[attr as keyof T], val)) {
        changed[attr as keyof T] = val;
      } else {
        delete changed[attr as keyof T];
      }
      unset ? delete current[attr as keyof T] : (current[attr as keyof T] = val);
    }

    // Update the `id`.
    if (this.idAttribute in attrs) this.id = this.get(this.idAttribute);

    // Recalculate computed properties whose deps changed, before any event
    // fires, so that listeners see them current.
    const computedChanges = [];
    if (changes.length && priv.computedDefs) {
      for (const [key, def] of Object.entries(priv.computedDefs)) {
        if (def.deps.some((dep) => changes.includes(dep)) && updateComputed(this, priv, key, def)) {
          computedChanges.push(key);
        }
      }
    }

    // `write` fires even when silent, and before the change events, so that
    // state mirroring the model (collection indexes, signals) is current by
    // the time those fire.
    if (changes.length) this.trigger('write', this, changes.concat(computedChanges), options);

    // Trigger all relevant attribute changes, then computed ones.
    if (!silent) {
      if (changes.length) this._pending = options;
      for (let i = 0; i < changes.length; i++) {
        this.trigger('change:' + changes[i], this, current[changes[i]], options);
      }
      for (const key of computedChanges) {
        (changed as any)[key] = priv.computedCache[key];
        this.trigger('change:' + key, this, priv.computedCache[key], options);
      }
    }

    if (changing) return this;

    if (!silent) {
      // You might be wondering why there's a `while` loop here. Changes can
      // be recursively nested within `"change"` events.
      while (this._pending) {
        options = this._pending as ModelOptions;
        this._pending = false;
        this.trigger('change', this, options);
      }
    }
    this._pending = false;
    this._changing = false;

    // Auto-save: schedule a debounced write when autoSync is on and there
    // were actual changes that originated from application code (not a
    // storage read or an explicit noAutoSave call).
    if (
      priv.state === 'ready' &&
      this.autoSync &&
      getStorage(this) &&
      changes.length &&
      !options.fromStorage &&
      !options.noAutoSave
    ) {
      scheduleAutoSave(this, () => this.save(null, { noAutoSave: true }), this.autoSyncDelay);
    }

    return this;
  }

  /**
   * Remove an attribute from the model, firing `"change"`. `unset` is a noop
   * if the attribute doesn't exist.
   */
  unset(attr: keyof T, options?: ModelOptions): this {
    return this.set(attr as string, undefined, Object.assign({}, options, { unset: true }));
  }

  /**
   * Clear all attributes on the model, firing `"change"`.
   */
  clear(options?: ModelOptions): this {
    const attrs: Partial<T> = {};
    for (const key in this.attributes) attrs[key as keyof T] = undefined;
    return this.set(attrs, Object.assign({}, options, { unset: true }));
  }

  /**
   * Determine if the model has changed since the last `"change"` event.
   * If you specify an attribute name, determine if that attribute has changed.
   */
  hasChanged(attr?: keyof T): boolean {
    if (attr == null) return !isEmpty(this.changed);
    return has(this.changed, attr as string);
  }

  /**
   * Return an object containing all the attributes that have changed, or
   * false if there are no changed attributes. Useful for determining what
   * parts of a view need to be updated and/or what attributes need to be
   * persisted to the server. Unset attributes will be set to undefined.
   * You can also pass an attributes object to diff against the model,
   * determining if there *would be* a change.
   */
  changedAttributes(diff?: Partial<T>): Partial<T> | false {
    if (!diff) {
      return this.hasChanged() ? clone(this.changed) : false;
    }

    const old = this._changing ? this._previousAttributes : this.attributes;
    const changed: Partial<T> = {};
    let hasChanged = false;
    for (const attr in diff) {
      const val = diff[attr as keyof T];
      if (isEqual(old[attr as keyof T], val)) continue;
      changed[attr as keyof T] = val;
      hasChanged = true;
    }
    return hasChanged ? changed : false;
  }

  /**
   * Get the previous value of an attribute, recorded at the time the last
   * `"change"` event was fired.
   */
  previous<K extends keyof T>(attr: K): T[K] | null {
    if (attr == null || !this._previousAttributes) return null;
    return this._previousAttributes[attr];
  }

  /**
   * Get all of the attributes of the model at the time of the previous
   * `"change"` event.
   */
  previousAttributes(): T | undefined {
    return this._previousAttributes ? clone(this._previousAttributes) : undefined;
  }

  /**
   * Fetch the model from the server, merging the response with the model's
   * local attributes. Any changed attributes will trigger a "change" event.
   */
  fetch(options: Options = {}): any {
    options = Object.assign({ parse: true }, options);

    const success = options.success;
    const promise = options.promise ? getResolveablePromise() : undefined;

    options.success = (resp: any) => {
      const serverAttrs = options.parse ? this.parse(resp, options) : resp;
      // fromStorage prevents the set() from triggering auto-save on reads
      if (!this.set(serverAttrs, Object.assign({}, options, { fromStorage: true }))) {
        // The fetched attributes failed validation (`'invalid'` has fired).
        // Settle the promise with the error rather than leave it pending.
        promise && promise.reject(this.validationError);
        return false;
      }
      if (success) success.call(options.context, this, resp, options);
      this.trigger('sync', this, resp, options);
      promise && promise.resolve(resp);
    };

    wrapError(this, options, promise);

    // With `promise`, the sync's outcome is bridged to it however the sync
    // reports it: through the callbacks, or through the promise it returns.
    const result = bridgeSyncToPromise(options, promise, () => this.sync('read', this, options));
    return promise ?? result;
  }

  /**
   * Set a hash of model attributes, and sync the model to the server.
   * If the server returns an attributes hash that differs, the model's
   * state will be `set` again.
   */
  save(key?: string | null | Partial<T>, val?: any, options?: ModelOptions): any {
    // Handle both `"key", value` and `{key: value}` -style arguments.
    let attrs: Partial<T> | undefined;
    if (key == null || typeof key === 'object') {
      attrs = key as Partial<T>;
      options = val as ModelOptions;
    } else {
      attrs = {} as Partial<T>;
      attrs[key as keyof T] = val;
    }

    options = Object.assign({ validate: true, parse: true }, options);
    const wait = options.wait;
    const return_promise = options.promise;
    const promise = return_promise ? getResolveablePromise() : undefined;

    // If we're not waiting and attributes exist, save acts as
    // `set(attr).save(null, opts)` with validation. Otherwise, check if
    // the model will be valid when the attributes, if any, are set.
    const valid = attrs && !wait ? !!this.set(attrs, options) : this._validate(attrs || {}, options);
    if (!valid) {
      // Nothing is synced (`'invalid'` has fired). With `promise`, hand back a
      // rejected promise rather than `false`, so the promise contract holds
      // for every outcome.
      if (!promise) return false;
      promise.reject(this.validationError);
      return promise;
    }

    // After a successful server-side save, the client is (optionally)
    // updated with the server-side state.
    const success = options.success;
    const error = options.error;
    const attributes = this.attributes;

    options.success = (resp: any) => {
      // Ensure attributes are restored during synchronous saves.
      this.attributes = attributes;
      let serverAttrs = options.parse ? this.parse(resp, options) : resp;
      if (wait) serverAttrs = Object.assign({}, attrs, serverAttrs);
      if (serverAttrs && !this.set(serverAttrs, options)) {
        // The server attributes failed validation (`'invalid'` has fired).
        // Settle the promise with the error rather than leave it pending.
        return_promise && promise.reject(this.validationError);
        return false;
      }
      if (success) success.call(options.context, this, resp, options);
      this.trigger('sync', this, resp, options);
      return_promise && promise.resolve();
    };

    options.error = (model: this, e: any, options: Options) => {
      error && error.call(options.context, model, e, options);
      return_promise && promise.reject(e);
    };

    wrapError(this, options);

    // Set temporary attributes if `{wait: true}` to properly find new ids.
    if (attrs && wait) this.attributes = Object.assign(Object.create(null), attributes, attrs);

    const method = this.isNew() ? 'create' : options.patch ? 'patch' : 'update';
    if (method === 'patch' && !options.attrs) options.attrs = attrs;
    // With `promise`, the sync's outcome is bridged to it however the sync
    // reports it: through the callbacks, or through the promise it returns.
    const xhr = bridgeSyncToPromise(options, promise, () => this.sync(method, this, options));

    // Restore attributes.
    this.attributes = attributes;

    return promise ?? xhr;
  }

  /**
   * Destroy this model on the server if it was already persisted.
   * Optimistically removes the model from its collection, if it has one.
   * If `wait: true` is passed, waits for the server to respond before removal.
   */
  destroy(options?: ModelOptions): any {
    cancelAutoSave(this);
    options = options ? clone(options) : {};
    const success = options.success;
    const wait = options.wait;

    const destroy = () => {
      this.stopListening();
      this.trigger('destroy', this, this.collection, options);
    };

    options.success = (resp: any) => {
      if (wait) destroy();
      if (success) success.call(options.context, this, resp, options);
      if (!this.isNew()) this.trigger('sync', this, resp, options);
    };

    // A debounced auto-save may already have fired and be in flight.
    // cancelAutoSave() above only stops a *pending* timer, so sequence the
    // delete after any in-flight save; otherwise the late write could land
    // after the delete and resurrect the record. Capture the collection now,
    // the optimistic in-memory removal below nulls `model.collection` before
    // the deferred sync runs, but the storage layer still needs it to drop
    // this id from the collection's persisted index.
    const inFlightSave = awaitInFlightSaves(this);
    if (inFlightSave && this.collection) options.collection = this.collection;

    let xhr: any = false;
    if (this.isNew()) {
      defer(options.success);
    } else {
      wrapError(this, options);
      xhr = inFlightSave
        ? inFlightSave.then(() => this.sync('delete', this, options))
        : this.sync('delete', this, options);
    }
    if (!wait) destroy();
    return xhr;
  }

  get urlRoot(): string {
    return this._urlRoot;
  }

  set urlRoot(root: string) {
    this._urlRoot = root;
  }

  /**
   * Default URL for the model's representation on the server -- if you're
   * using Backbone's restful methods, override this to change the endpoint
   * that will be called.
   */
  get url(): string {
    if (this._url) return this._url;

    const base = result(this, 'urlRoot') || result(this.collection, 'url') || urlError();
    if (this.isNew()) return base as string;
    const id = this.get(this.idAttribute);
    return (base as string).replace(/[^\/]$/, '$&/') + encodeURIComponent(String(id));
  }

  set url(url: string) {
    this._url = url;
  }

  /**
   * **parse** converts a response into the hash of attributes to be `set` on
   * the model. The default implementation is just to pass the response along.
   */
  parse(resp: any, options?: ModelOptions): Partial<T> | null | void {
    return resp;
  }

  /**
   * A model is new if it has never been saved to the server, and lacks an id.
   */
  isNew(): boolean {
    return !this.has(this.idAttribute);
  }

  /**
   * Check if the model is currently in a valid state.
   */
  isValid(options?: ModelOptions): boolean {
    return this._validate({}, Object.assign({}, options, { validate: true }));
  }

  /**
   * Subscribe to model changes. Returns an unsubscribe function.
   *
   * `model.subscribe(callback)` — fires on any attribute change, receives `(model, changed)`.
   * `model.subscribe(event, callback)` — subscribe to a specific event (base EventEmitter form).
   *
   * Compatible with React's `useSyncExternalStore` and other store-style APIs.
   */
  subscribe(event: string, callback: EventCallback, context?: unknown): () => void;
  subscribe(callback: (model: this, changed: Partial<T>) => void): () => void;
  subscribe(
    eventOrCallback: string | ((model: this, changed: Partial<T>) => void),
    callback?: EventCallback,
    context?: unknown,
  ): () => void {
    if (typeof eventOrCallback === 'function') {
      const cb = (model: this) => (eventOrCallback as (model: this, changed: Partial<T>) => void)(model, this.changed);
      this.on('change', cb);
      return () => this.off('change', cb);
    }
    return super.subscribe(eventOrCallback, callback, context);
  }

  /**
   * Run validation against the next complete set of model attributes,
   * returning `true` if all is well. Otherwise, fire an `"invalid"` event.
   */
  _validate(attrs: Partial<T> | ObjectWithId, options?: ModelOptions): boolean {
    if (!options?.validate || !this.validate) return true;
    attrs = Object.assign({}, this.attributes, attrs);
    const error = (this.validationError = this.validate(attrs, options) || null);
    if (!error) return true;
    this.trigger('invalid', this, error, Object.assign(options, { validationError: error }));
    return false;
  }
}
