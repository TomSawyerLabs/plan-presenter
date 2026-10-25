import { describe, expect, test } from "bun:test";
import { sendStatus } from "../src/send-status.ts";

const session = (deliveredBatch: number, agentWaiting: boolean) => ({
  deliveredBatch,
  agentWaiting,
});
const SAVED = "Saved. Your agent will see them next time it checks.";
const HAS = "Your agent has them.";

describe("sendStatus", () => {
  test("nothing sent: nothing to say", () => {
    expect(sendStatus({ sent: null, items: [{ batch: null }], session: session(0, false) })).toBe(
      null,
    );
  });

  test("no agent waiting: the host holds them", () => {
    const items = [{ batch: 1 }, { batch: 1 }, { batch: 1 }];
    expect(sendStatus({ sent: { count: 3, batch: 1 }, items, session: session(0, false) })).toBe(
      `Sent 3 comments. ${SAVED}`,
    );
  });

  test("an agent waiting has them at once", () => {
    const items = [{ batch: 1 }];
    expect(sendStatus({ sent: { count: 1, batch: 1 }, items, session: session(0, true) })).toBe(
      `Sent 1 comment. ${HAS}`,
    );
  });

  test("flips once an agent picks the send up, even after it stops waiting", () => {
    const items = [{ batch: 2 }, { batch: 2 }];
    const sent = { count: 2, batch: 2 };
    expect(sendStatus({ sent, items, session: session(1, false) })).toBe(
      `Sent 2 comments. ${SAVED}`,
    );
    expect(sendStatus({ sent, items, session: session(2, false) })).toBe(`Sent 2 comments. ${HAS}`);
  });

  test("after a reload, items still held are reported without a send in this tab", () => {
    const items = [{ batch: 1 }, { batch: 2 }, { batch: 2 }, { batch: null }];
    expect(sendStatus({ sent: null, items, session: session(1, false) })).toBe(
      `Sent 2 comments. ${SAVED}`,
    );
    expect(sendStatus({ sent: null, items, session: session(2, false) })).toBe(null);
  });
});
