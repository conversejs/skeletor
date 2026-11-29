import { assert } from 'chai';
import { Signal } from 'signal-polyfill';
import { Collection } from '../src/collection';
import { Model } from '../src/model';
import { createSignals } from '../src/signals';

const { attrSignal, collectionSignal } = createSignals(Signal);

/** Counts how often a computation that reads `signal` reruns. */
function track(signal: { get(): unknown }) {
  const tracked = { runs: 0, computed: undefined as Signal.Computed<unknown> };
  tracked.computed = new Signal.Computed(() => {
    tracked.runs++;
    return signal.get();
  });
  tracked.computed.get();
  return tracked;
}

/** Counts how often a watcher of `signal` is told that it may have changed. It is told once, until it watches again. */
function watch(signal: Signal.Computed<unknown>) {
  const watched = { notified: 0 };
  const watcher = new Signal.subtle.Watcher(() => watched.notified++);
  watcher.watch(signal);
  signal.get();
  return watched;
}

class User extends Model {
  get computed() {
    return {
      fullName: {
        deps: ['first', 'last'],
        fn: (m: Model) => `${m.get('first')} ${m.get('last')}`,
      },
    };
  }
}

describe('createSignals', function () {
  it('returns the same functions for the same Signal', function () {
    const again = createSignals(Signal);
    assert.strictEqual(again.attrSignal, attrSignal);
    assert.strictEqual(again.collectionSignal, collectionSignal);
  });

  it('shares its signals between callers that set it up separately', function () {
    const model = new Model({ name: 'Alice' });
    const coll = new Collection();
    const again = createSignals(Signal);
    assert.strictEqual(again.attrSignal(model, 'name'), attrSignal(model, 'name'));
    assert.strictEqual(again.collectionSignal(coll), collectionSignal(coll));
  });

  it('makes its signals with the Signal it was given', function () {
    class State<T> extends Signal.State<T> {}
    class Computed<T> extends Signal.Computed<T> {}
    const other = createSignals({ State, Computed });
    assert.notStrictEqual(other.attrSignal, attrSignal);

    const model = new Model({ name: 'Alice' });
    assert.instanceOf(other.attrSignal(model, 'name'), Computed);
    assert.instanceOf(other.collectionSignal(new Collection()), Computed);
    assert.notInstanceOf(attrSignal(model, 'name'), Computed);
  });
});

describe('attrSignal', function () {
  it('holds the attribute and follows it', function () {
    const model = new Model({ name: 'Alice' });
    const name = attrSignal(model, 'name');
    assert.equal(name.get(), 'Alice');

    model.set('name', 'Bob');
    assert.equal(name.get(), 'Bob');

    model.unset('name');
    assert.isUndefined(name.get());
  });

  it('returns the same signal for the same model and key', function () {
    const model = new Model({ name: 'Alice' });
    assert.strictEqual(attrSignal(model, 'name'), attrSignal(model, 'name'));
    assert.notStrictEqual(attrSignal(model, 'name'), attrSignal(model, 'other'));
    assert.notStrictEqual(attrSignal(model, 'name'), attrSignal(new Model({ name: 'Alice' }), 'name'));
  });

  it('is tracked by a Signal.Computed that reads it', function () {
    const model = new Model({ name: 'alice' });
    const upper = new Signal.Computed(() => String(attrSignal(model, 'name').get()).toUpperCase());
    assert.equal(upper.get(), 'ALICE');

    model.set('name', 'bob');
    assert.equal(upper.get(), 'BOB');
  });

  it('notifies a watcher', function () {
    const model = new Model({ name: 'Alice' });
    const watched = watch(attrSignal(model, 'name'));
    model.set('name', 'Bob');
    assert.equal(watched.notified, 1);
  });

  it('follows a silent set', function () {
    const model = new Model({ status: 'online' });
    const status = attrSignal(model, 'status');
    const watched = watch(status);

    model.set('status', 'away', { silent: true });
    assert.equal(watched.notified, 1);
    assert.equal(status.get(), 'away');
  });

  it('follows a computed property', function () {
    const user = new User({ first: 'Alice', last: 'Smith' });
    const fullName = attrSignal(user, 'fullName');
    assert.equal(fullName.get(), 'Alice Smith');

    user.set('first', 'Bob');
    assert.equal(fullName.get(), 'Bob Smith');
  });

  it('follows a computed property whose dependency is set silently', function () {
    const user = new User({ first: 'Alice', last: 'Smith' });
    const fullName = attrSignal(user, 'fullName');

    user.set('last', 'Jones', { silent: true });
    assert.equal(fullName.get(), 'Alice Jones');
  });

  it('changes only when its own key does', function () {
    const model = new Model({ a: 1, b: 1 });
    const a = attrSignal(model, 'a');
    const tracked = track(a);
    const watched = watch(a);

    model.set('b', 2);
    model.set('b', 3, { silent: true });
    tracked.computed.get();
    assert.equal(tracked.runs, 1);
    assert.equal(watched.notified, 0);

    model.set({ a: 2, b: 4 });
    tracked.computed.get();
    assert.equal(tracked.runs, 2);
  });

  it('holds undefined for a key the model does not have yet', function () {
    const model = new Model();
    const nick = attrSignal(model, 'nick');
    assert.isUndefined(nick.get());

    model.set('nick', 'ally');
    assert.equal(nick.get(), 'ally');
  });

  it('cannot be written', function () {
    const model = new Model({ name: 'Alice' });
    const name = attrSignal(model, 'name');
    assert.instanceOf(name, Signal.Computed);
    assert.notInstanceOf(name, Signal.State);
    assert.isUndefined((name as any).set);
  });
});

describe('collectionSignal', function () {
  it('holds the models in collection order', function () {
    const coll = new Collection([{ id: 2 }, { id: 1 }], { comparator: 'id' });
    const models = collectionSignal(coll);
    assert.deepEqual(models.get(), [coll.get(1), coll.get(2)]);
    assert.notStrictEqual(models.get(), coll.models, 'a snapshot, not the live array');
  });

  it('returns the same signal for the same collection', function () {
    const coll = new Collection();
    assert.strictEqual(collectionSignal(coll), collectionSignal(coll));
    assert.notStrictEqual(collectionSignal(coll), collectionSignal(new Collection()));
  });

  it('holds a new array after add, remove, reset and sort', function () {
    const coll = new Collection([{ id: 1 }, { id: 2 }]);
    const models = collectionSignal(coll);
    let previous = models.get();
    const changed = () => {
      const current = models.get();
      const isNew = current !== previous;
      previous = current;
      return isNew;
    };

    coll.add({ id: 3 });
    assert.isTrue(changed());
    assert.lengthOf(models.get(), 3);

    coll.remove(coll.at(0));
    assert.isTrue(changed());
    assert.deepEqual(
      models.get().map((m) => m.id),
      [2, 3],
    );

    coll.reset([{ id: 9 }, { id: 8 }]);
    assert.isTrue(changed());
    assert.deepEqual(
      models.get().map((m) => m.id),
      [9, 8],
    );

    coll.comparator = 'id';
    coll.sort();
    assert.isTrue(changed());
    assert.deepEqual(
      models.get().map((m) => m.id),
      [8, 9],
    );
  });

  it('follows silent add, remove, reset and sort', function () {
    const coll = new Collection([{ id: 1 }, { id: 2 }]);
    const models = collectionSignal(coll);
    const ids = new Signal.Computed(() => models.get().map((m) => m.id));
    const watched = watch(ids);
    const silent = { silent: true };

    coll.add({ id: 3 }, silent);
    assert.equal(watched.notified, 1);
    assert.deepEqual(ids.get(), [1, 2, 3]);

    coll.remove(coll.get(1), silent);
    assert.deepEqual(ids.get(), [2, 3]);

    coll.reset([{ id: 9 }, { id: 8 }], silent);
    assert.deepEqual(ids.get(), [9, 8]);

    coll.comparator = 'id';
    coll.sort(silent);
    assert.deepEqual(ids.get(), [8, 9]);
  });

  it('follows a collection that is filled silently, like a fetch from storage', function () {
    const coll = new Collection();
    const count = new Signal.Computed(() => collectionSignal(coll).get().length);
    assert.equal(count.get(), 0);

    coll.set([{ id: 1 }, { id: 2 }], { add: true, remove: false, silent: true });
    assert.equal(count.get(), 2);
  });

  it('keeps its snapshot when an operation changes nothing', function () {
    const coll = new Collection([{ id: 1 }, { id: 2 }], { comparator: 'id' });
    const models = collectionSignal(coll);
    const snapshot = models.get();
    const watched = watch(models);

    coll.add({ id: 1 });
    coll.remove({ id: 99 });
    coll.sort();
    coll.set([{ id: 1 }, { id: 2 }]);
    assert.strictEqual(models.get(), snapshot);
    assert.equal(watched.notified, 0);
  });

  it('does not change when a member changes', function () {
    const coll = new Collection([{ id: 1, name: 'Alice' }]);
    const models = collectionSignal(coll);
    const snapshot = models.get();

    coll.get(1).set('name', 'Bob');
    assert.strictEqual(models.get(), snapshot);
  });

  it('builds the snapshot once for many changes between two reads', function () {
    const coll = new Collection();
    const models = collectionSignal(coll);
    models.get();

    // Count how often the models are copied, by how often they are read.
    let live = coll.models;
    let reads = 0;
    Object.defineProperty(coll, 'models', {
      get() {
        reads++;
        return live;
      },
      set(value) {
        live = value;
      },
    });

    for (let i = 0; i < 100; i++) coll.add({ id: i });
    reads = 0;
    assert.lengthOf(models.get(), 100);
    models.get();
    assert.equal(reads, 1);
  });

  it('can be combined in a Signal.Computed', function () {
    const feeds = new Collection([{ id: 'a' }, { id: 'b' }]);
    const posts = new Map(feeds.map((feed: Model) => [feed, new Collection()]));
    const timeline = new Signal.Computed(() =>
      collectionSignal(feeds)
        .get()
        .flatMap((feed) => collectionSignal(posts.get(feed)).get())
        .map((post) => post.id),
    );
    assert.deepEqual(timeline.get(), []);

    posts.get(feeds.get('a')).add({ id: 1 });
    posts.get(feeds.get('b')).add({ id: 2 }, { silent: true });
    assert.deepEqual(timeline.get(), [1, 2]);

    feeds.remove(feeds.get('a'));
    assert.deepEqual(timeline.get(), [2]);
  });

  it('cannot be written', function () {
    const models = collectionSignal(new Collection());
    assert.instanceOf(models, Signal.Computed);
    assert.isUndefined((models as any).set);
  });
});
