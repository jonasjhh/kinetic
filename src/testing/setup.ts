import { afterEach } from "vitest";

// The pipeline tests compute for many seconds without a pause. Vitest's
// worker has to get a turn in between, or its progress reports time out and
// the run fails although every test passed.
afterEach(() => new Promise((resolve) => setTimeout(resolve, 20)));
