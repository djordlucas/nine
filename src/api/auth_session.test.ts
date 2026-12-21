import { existsSync } from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { authSessionPath, newSessionStore, secureRequest, type SessionStore } from "./auth_session.js";
import { baseConfig, doReq, makeRequest, startTestServer } from "./helpers.test.js";
import { Server, type Config } from "./server.js";

// Port of internal/api/auth_session_test.go.
//
// sessionCookieName and csrfHeader are module-private in auth_session.ts; the
// literals are used the way the Go test uses the package constants.
const sessionCookieName = "nine_session";
const csrfHeader = "X-Nine-CSRF";

interface authBody {
  auth_required?: boolean;
  authenticated?: boolean;
  csrf_token?: string;
}

// signIn logs in and returns the session cookie value and CSRF token.
async function signIn(base: string, token: string): Promise<{ cookie: string; csrf: string }> {
  const w = await doReq(base, "POST", authSessionPath, `{"token":"${token}"}`);
  expect(w.status).toBe(200);
  const setCookie = w.setCookies[0]!;
  expect(setCookie).toContain(`${sessionCookieName}=`);
  const b = w.json() as authBody;
  expect(b.csrf_token ?? "").not.toBe("");
  return {
    cookie: setCookie.split(";")[0]!,
    csrf: b.csrf_token!,
  };
}

function cookieHeader(cookie: string): Record<string, string> {
  return { Cookie: cookie };
}

describe("auth session", () => {
  it("sign-in sets a hardened cookie", async () => {
    const base = await startTestServer({}, { auth_token: "secret" });
    const { cookie } = await signIn(base, "secret");
    const setCookie = `nine_session=${cookie.split("=")[1]}`;

    // The cookie value must not carry the API token.
    expect(setCookie).not.toContain("secret");
    // Attributes from the raw Set-Cookie header.
    const base2 = await startTestServer({}, { auth_token: "secret" });
    const w = await doReq(base2, "POST", authSessionPath, `{"token":"secret"}`);
    const raw = w.setCookies[0]!;
    expect(raw).toContain("HttpOnly");
    expect(raw).toContain("SameSite=Strict");
    expect(raw).toContain("Path=/");
    expect(raw).not.toContain("Secure"); // plain HTTP: the browser would drop it
  });

  it("refuses the wrong token without a cookie", async () => {
    const base = await startTestServer({}, { auth_token: "secret" });
    const w = await doReq(base, "POST", authSessionPath, `{"token":"guess"}`);
    expect(w.status).toBe(401);
    expect(w.setCookies).toHaveLength(0);
  });

  it("reports state for anonymous, cookie and bearer callers", async () => {
    const base = await startTestServer({}, { auth_token: "secret" });

    const anon = (await doReq(base, "GET", authSessionPath)).json() as authBody;
    expect(anon.auth_required).toBe(true);
    expect(anon.authenticated).not.toBe(true);
    expect(anon.csrf_token).toBeUndefined();

    const { cookie, csrf } = await signIn(base, "secret");
    const authed = (await doReq(base, "GET", authSessionPath, undefined, cookieHeader(cookie))).json() as authBody;
    expect(authed.authenticated).toBe(true);
    expect(authed.csrf_token).toBe(csrf);

    const bearer = (await doReq(base, "GET", authSessionPath, undefined, { Authorization: "Bearer secret" })).json() as authBody;
    expect(bearer.authenticated).toBe(true);
    expect(bearer.csrf_token).toBeUndefined();
  });

  it("answers 200 and no cookie when no token is configured", async () => {
    const base = await startTestServer({}, { auth_token: "" });
    const b = (await doReq(base, "GET", authSessionPath)).json() as authBody;
    expect(b.auth_required).not.toBe(true);
    expect(b.authenticated).toBe(true);

    const w = await doReq(base, "POST", authSessionPath, `{"token":"anything"}`);
    expect(w.status).toBe(200);
    expect(w.setCookies).toHaveLength(0);
  });

  it("authenticates reads with the cookie and refuses a forged one", async () => {
    const base = await startTestServer({}, { auth_token: "secret" });
    const { cookie } = await signIn(base, "secret");

    const ok = await doReq(base, "GET", "/api/v1/docs", undefined, cookieHeader(cookie));
    expect(ok.status).toBe(200);

    const forged = await doReq(base, "GET", "/api/v1/docs", undefined, cookieHeader(`${sessionCookieName}=forged`));
    expect(forged.status).toBe(401);
  });

  it("requires same-origin and CSRF for cookie writes", async () => {
    const base = await startTestServer({}, { auth_token: "secret" });
    const { cookie, csrf } = await signIn(base, "secret");

    const cases: Array<[string, string, string, number]> = [
      // [name, origin, csrf, want] — want 0 means "anything but 401/403".
      ["no origin", "", csrf, 403],
      ["other origin", "https://evil.example", csrf, 403],
      ["no csrf", base, "", 403],
      ["wrong csrf", base, "nope", 403],
      ["same origin with csrf", base, csrf, 0],
    ];
    for (const [name, origin, csrfValue, want] of cases) {
      const headers: Record<string, string> = cookieHeader(cookie);
      if (origin !== "") headers["Origin"] = origin;
      if (csrfValue !== "") headers[csrfHeader] = csrfValue;
      const w = await doReq(base, "POST", "/api/v1/plugins/reload", undefined, headers);
      if (want === 0) {
        expect([401, 403], name).not.toContain(w.status);
      } else {
        expect(w.status, name).toBe(want);
      }
    }
  });

  it("requires the origin on a cross-origin cookie WebSocket handshake", async () => {
    const base = await startTestServer({}, { auth_token: "secret" });
    const { cookie } = await signIn(base, "secret");

    const w = await new Promise<{ status: number }>((resolve, reject) => {
      const u = new URL(`${base}/ws/v1/conversations/abc/messages`);
      const req = http.request(
        {
          hostname: u.hostname,
          port: Number(u.port),
          path: u.pathname,
          method: "GET",
          headers: {
            Host: "example.com",
            Upgrade: "websocket",
            Origin: "https://evil.example",
            Cookie: cookie,
          },
        },
        (res) => {
          resolve({ status: res.statusCode ?? 0 });
          res.resume();
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(w.status).toBe(403);
  });

  it("sign-out ends the session and expires the cookie", async () => {
    const base = await startTestServer({}, { auth_token: "secret" });
    const { cookie } = await signIn(base, "secret");

    const out = await doReq(base, "DELETE", authSessionPath, undefined, cookieHeader(cookie));
    expect(out.status).toBe(204);
    expect(out.setCookies).toHaveLength(1);
    expect(out.setCookies[0]).toMatch(/Max-Age=-?\d/);
    expect(out.setCookies[0]).toContain("Max-Age=0");

    const after = await doReq(base, "GET", "/api/v1/docs", undefined, cookieHeader(cookie));
    expect(after.status).toBe(401);
  });
});

describe("session store", () => {
  it("expires idle sessions and caps the store LRU", () => {
    const st = newSessionStore() as SessionStore & { now: () => Date; m: Map<string, unknown> };
    let now = new Date();
    st.now = () => now;

    const [id] = st.create();
    now = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000 + 60_000); // sessionIdle + 1min
    expect(st.lookup(id)[1]).toBe(false);

    const [first] = st.create();
    for (let i = 0; i < 1000; i++) {
      now = new Date(now.getTime() + 1000);
      st.create();
    }
    expect(st.lookup(first)[1]).toBe(false);
    expect(st.m.size).toBeLessThanOrEqual(1000);
  });
});

describe("secure cookie behind a trusted proxy", () => {
  function serverWithTrustedProxies(entries: string[]): Server {
    return new Server({
      apiConfig: baseConfig({ trusted_proxies: entries }),
      socketPath: "/nonexistent/nine-api-test.sock",
      version: "test",
      startTime: new Date(),
      webUI: "v2",
    } as Config);
  }

  it("believes X-Forwarded-Proto only from a trusted peer", () => {
    const s = serverWithTrustedProxies(["10.0.0.0/8"]);
    const trusted = makeRequest(
      "POST",
      authSessionPath,
      { "X-Forwarded-Proto": "https" },
      "10.1.2.3:5555",
    );
    expect(secureRequest(s, trusted)).toBe(true);

    const untrusted = makeRequest(
      "POST",
      authSessionPath,
      { "X-Forwarded-Proto": "https" },
      "203.0.113.9:5555",
    );
    expect(secureRequest(s, untrusted)).toBe(false);
  });
});

// The Go test served an embedded web UI build; ninev2 serves web2/dist, which
// exists only after a web build, so the serving test is gated on it.
const webDist = fileURLToPath(new URL("../../web2/dist/", import.meta.url));
const uiBuilt = existsSync(webDist);

describe("UI served beside the API", () => {
  it.skipIf(!uiBuilt)("serves the app without auth but keeps the API closed", async () => {
    const base = await startTestServer({}, { auth_token: "secret" });

    const ui = await doReq(base, "GET", "/processes");
    expect(ui.status).toBe(200);
    expect(ui.headers["content-type"]).toContain("text/html");

    const api = await doReq(base, "GET", "/api/v1/docs");
    expect(api.status).toBe(401);
  });

  it.skipIf(!uiBuilt)("404s the UI when ui = false", async () => {
    const base = await startTestServer({}, { ui: false });
    const w = await doReq(base, "GET", "/processes");
    expect(w.status).toBe(404);
  });
});
