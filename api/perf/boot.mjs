import { handleBootPerf } from "../../server/perf/handler.mjs";

export default {
  fetch(request) {
    return handleBootPerf(request);
  }
};
