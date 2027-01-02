export function register(api, deps) {
  const { attach, streamSSE, err } = deps;

  api.get("/sessions/:id/attach", async c => {
    const id = c.req.param("id");
    const since = c.req.query("since") || c.req.header("last-event-id") || "";
    const buffered = [];
    let liveWrite = null;
    let wakeWait = null;
    let closed = false;

    const write = chunk => {
      if (closed) return;
      if (liveWrite) liveWrite(chunk);
      else buffered.push(chunk);
    };

    const signalClose = () => {
      closed = true;
      wakeWait?.();
      wakeWait = null;
    };

    let sub;
    try {
      sub = await attach.openStream(id, {
        since,
        write,
        end: signalClose,
      });
    } catch (e) {
      if (String(e?.message || "").startsWith("unknown session") || e?.code === "no_such_session") {
        return err(c, 404, "no_such_session");
      }
      throw e;
    }

    c.header("X-Accel-Buffering", "no");
    c.header("Cache-Control", "no-cache, no-transform");
    return streamSSE(c, async stream => {
      let open = !closed;
      const stop = () => {
        open = false;
        closed = true;
        wakeWait?.();
        wakeWait = null;
      };
      liveWrite = chunk => {
        if (!open) return;
        stream.write(chunk).catch(() => {
          stop();
          sub.close();
        });
      };
      stream.onAbort(() => {
        stop();
        sub.close();
      });

      for (const chunk of buffered.splice(0)) {
        try {
          await stream.write(chunk);
        } catch {
          stop();
          break;
        }
      }

      while (open) {
        await new Promise(resolve => {
          const timer = setTimeout(() => {
            wakeWait = null;
            resolve();
          }, 15_000);
          timer.unref?.();
          wakeWait = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        if (!open) break;
        try {
          await stream.write(": ping\n\n");
        } catch {
          break;
        }
      }
      sub.close();
    });
  });

  api.post("/sessions/:id/attach/rpc", async c => {
    const id = c.req.param("id");
    let body;
    try {
      body = await c.req.json();
    } catch {
      return err(c, 400, "invalid_json");
    }
    try {
      const res = await attach.handleRpc(id, body);
      return c.json(res);
    } catch (e) {
      if (e?.code === "no_such_session" || String(e?.message || "").startsWith("unknown session")) {
        return err(c, 404, "no_such_session");
      }
      throw e;
    }
  });
}
