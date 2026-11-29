import assert from "node:assert/strict";
import { test } from "node:test";
import { createIsolatedServerFixture } from "./helpers/isolated-server-fixture.js";
import { syncListServer } from "./helpers/sync-list-server.js";

test("chats, open or closed, get sync words, and state says how old the sync server's list behind them is", async () => {
  const fixture = await createIsolatedServerFixture();
  const chat = async () => {
    const { id } = await (await fixture.post("/api/chats")).json();
    await fixture.post(`/api/sessions/${id}/message`, { text: "hello" });
    await new Promise(resolve => setTimeout(resolve, 50));
    return id;
  };
  const previous = process.env.PI_SYNC_SERVER_URL;
  let sync;
  try {
    const open = await chat();
    const closed = await chat();
    assert.equal((await fixture.post(`/api/sessions/${closed}/close`, { kind: "chat" })).status, 200);
    // The sync server has both: the open one as it is here, the closed one continued on a laptop.
    sync = await syncListServer([{ sessionId: open, headEntryId: "e1" }, { sessionId: closed, headEntryId: "e9" }]);
    process.env.PI_SYNC_SERVER_URL = sync.url;
    fixture.supervisor.syncCopy = () => ({ head: "e1", detached: false, has: id => id === "e1", onlySettingsAfter: () => false });
    // The list is read in the background: the first state only asks for it.
    let state = await fixture.state();
    for (let i = 0; i < 100 && state.syncAge === undefined; i++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      state = await fixture.state();
    }
    assert.equal(state.chats.find(item => item.id === open).sync, "synced");
    assert.match(state.endedChats.find(item => item.id === closed).sync, /^on laptop · /, "a closed chat says where it went on");
    assert.ok(state.syncAge >= 0 && state.syncAge < 10_000, `the list's age in milliseconds (${state.syncAge})`);
  } finally {
    if (previous === undefined) delete process.env.PI_SYNC_SERVER_URL;
    else process.env.PI_SYNC_SERVER_URL = previous;
    await sync?.close();
    await fixture.close();
  }
});
