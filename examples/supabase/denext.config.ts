import { supabase } from "@denext/supabase";

export default {
  csp: {
    scriptSrc: ["'wasm-unsafe-eval'"],
  },
  plugins: [supabase()],
};
