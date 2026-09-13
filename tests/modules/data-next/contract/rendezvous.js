// The start barrier for the concurrent-update contract. The contract owns it end to end: it
// creates the barrier, hands it to the runner, and reads the evidence out of it itself. Nothing
// here asks a runner whether its run was concurrent - a boolean computed by the code under test is
// exactly what let an earlier revision of this suite pass a backend that executed its two updates
// one after the other.
//
// Protocol. A runner's participants must each, in this order:
//   1. open their own independent session on the shared store and prepare the model,
//   2. `arrive(barrier)` - "my session is open and I am about to write",
//   3. `awaitRelease(barrier)` - block until the contract lets go,
//   4. issue the update.
// `observeArrivals()` resolves as soon as every participant has arrived, and `release()` always
// runs afterwards, so a backend that cannot assemble its participants fails an assertion instead of
// hanging the suite.

const ARRIVED = 0;
const RELEASED = 1;
const SLOT_COUNT = 2;

/** Bounds the failure path only. Two real sessions reach the barrier in milliseconds; when they
 *  cannot, this budget is what turns "nobody ever arrived" into a failed assertion instead of a
 *  hung suite. No expiry here can make a non-overlapping run pass - the arrival count is read
 *  *after* the wait and asserted by the contract, so a budget that runs out only ever produces a
 *  count too low to satisfy it. */
const ARRIVAL_BUDGET_MS = 2_000;

function createBarrier() {
  return new Int32Array(new SharedArrayBuffer(SLOT_COUNT * Int32Array.BYTES_PER_ELEMENT));
}

function arrive(barrier) {
  Atomics.add(barrier, ARRIVED, 1);
  Atomics.notify(barrier, ARRIVED);
}

/** Blocks the calling thread until the contract releases the barrier. Untimed on purpose: the
 *  contract always releases, and a wait that proceeds on its own timeout is not a barrier at all -
 *  that is how an earlier `Atomics.wait(gate, slot, 0, 100)` let two writes drift apart while still
 *  looking like a start barrier. */
function awaitRelease(barrier) {
  while (Atomics.load(barrier, RELEASED) === 0) Atomics.wait(barrier, RELEASED, 0);
}

/** The non-blocking half of `awaitRelease`, for a participant that runs on a thread it may not
 *  block - a backend whose sessions are async handles on one JS thread rather than OS threads. Same
 *  barrier and same guarantee: it resolves only once the contract has released, so two such
 *  participants are both genuinely inside the window when they proceed. */
async function awaitReleaseAsync(barrier) {
  while (Atomics.load(barrier, RELEASED) === 0) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/** Resolves with however many participants had arrived - the contract's own observation, taken
 *  before anyone is allowed to write. */
async function observeArrivals(barrier, participants) {
  const deadline = Date.now() + ARRIVAL_BUDGET_MS;
  while (Atomics.load(barrier, ARRIVED) < participants && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  return Atomics.load(barrier, ARRIVED);
}

function release(barrier) {
  Atomics.store(barrier, RELEASED, 1);
  Atomics.notify(barrier, RELEASED);
}

export {
  ARRIVAL_BUDGET_MS,
  arrive,
  awaitRelease,
  awaitReleaseAsync,
  createBarrier,
  observeArrivals,
  release,
};
