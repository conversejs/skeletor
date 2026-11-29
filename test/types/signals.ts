/**
 * A consumer's view of the signals bridge: the signals it returns must have
 * the attribute and model types, and be accepted wherever the app's own
 * `Signal.Computed` is. Checked by `npm run check:dts`, never executed.
 */
import { Signal } from 'signal-polyfill';
import { Collection, Model, createSignals, type ReadonlySignal } from '@converse/skeletor';

type ContactAttributes = { id: number; name: string; nickname?: string };
class Contact extends Model<ContactAttributes> {}
class Contacts extends Collection<Contact> {}

/** Has the signature of the `watch` directive of `@lit-labs/signals`. */
declare function watch<T>(signal: Signal.State<T> | Signal.Computed<T>): T;

const { attrSignal, collectionSignal } = createSignals(Signal);
const contact = new Contact({ id: 1, name: 'Alice' });
const contacts = new Contacts();

// An attribute signal has the attribute's type.
export const name: string = attrSignal(contact, 'name').get();
export const nickname: string | undefined = attrSignal(contact, 'nickname').get();
// @ts-expect-error -- a string, not a number
export const wrong: number = attrSignal(contact, 'name').get();

// A key the attribute type doesn't name, and any key of an untyped model, is `unknown`.
export const label: unknown = attrSignal(contact, 'label').get();
// @ts-expect-error -- unknown, so it must be narrowed first
attrSignal(contact, 'label').get().length;
// @ts-expect-error -- unknown, so it must be narrowed first
attrSignal(new Model(), 'anything').get().length;

// A collection signal has the collection's model type.
export const models: Contact[] = collectionSignal(contacts).get();
export const names: string[] = collectionSignal(contacts)
  .get()
  .map((c) => c.get('name'));

// The signals are accepted where the app's `Signal.Computed` is...
watch(attrSignal(contact, 'name'));
watch(collectionSignal(contacts));
new Signal.subtle.Watcher(() => {}).watch(attrSignal(contact, 'name'), collectionSignal(contacts));
// (as a `Computed<unknown>`: TypeScript can't apply the app's generic
// `Computed` to the value type, so `get()` carries that instead)
export const computed: Signal.Computed<unknown> = attrSignal(contact, 'name');

// ...keep their types inside one...
export const count: Signal.Computed<number> = new Signal.Computed(() => collectionSignal(contacts).get().length);
export const upper = new Signal.Computed(() => attrSignal(contact, 'name').get().toUpperCase());

// ...and can't be written.
// @ts-expect-error -- read-only
attrSignal(contact, 'name').set('Bob');
// @ts-expect-error -- read-only
collectionSignal(contacts).set([]);
// @ts-expect-error -- not a state
export const state: Signal.State<string> = attrSignal(contact, 'name');

// The exported type names a signal without importing a signals library.
export const untied: ReadonlySignal<string> = attrSignal(contact, 'name');
export const tied: ReadonlySignal<Contact[], typeof Signal> = collectionSignal(contacts);
