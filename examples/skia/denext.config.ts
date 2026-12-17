import { skia } from "@denext/skia";

export default {
  csp: {
    scriptSrc: ["'wasm-unsafe-eval'"],
  },
  plugins: [skia()],
};
