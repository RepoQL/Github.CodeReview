import { runActionToExit } from "../dist/index.js";

// The review uploads artifacts, and an upload that stalled leaves a request that cannot be cancelled.
await runActionToExit("review");
