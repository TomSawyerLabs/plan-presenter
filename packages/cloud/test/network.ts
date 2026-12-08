import { setupNetwork } from "@msw/cloudflare";

/** Outbound requests (Access certs, Cloudflare API) are answered by test handlers. */
export const network = setupNetwork();
