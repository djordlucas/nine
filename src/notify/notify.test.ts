import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { EvNotification } from "../memory/journal_state.js";
import type { NotificationSinkConfig } from "../config/config.js";
import { EmailSink } from "./email.js";
import { Dispatcher, newDispatcher, NtfySink, sinksFromConfig, WebhookSink, type Notification } from "./notify.js";

function startHTTP(handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void): Promise<http.Server> {
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      handler(req, Buffer.concat(chunks).toString("utf8"), res);
    });
  });
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve(srv)));
}

function close(srv: http.Server): void {
  srv.close();
}

describe("WebhookSink", () => {
  it("posts JSON with the notification content-type", async () => {
    let gotCT = "";
    let gotBody = "";
    const srv = await startHTTP((req, body, res) => {
      gotCT = req.headers["content-type"] ?? "";
      gotBody = body;
      res.writeHead(204);
      res.end();
    });
    try {
      const s = new WebhookSink(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/hook`);
      await s.send(undefined, { id: "n1", agent_id: "a1", message: "goal stalled" });
      expect(gotCT).toBe("application/json");
      expect(JSON.parse(gotBody)).toEqual({ id: "n1", agent_id: "a1", message: "goal stalled" });
    } finally {
      close(srv);
    }
  });

  it("fails on a non-2xx response", async () => {
    const srv = await startHTTP((_req, _body, res) => {
      res.writeHead(500);
      res.end();
    });
    try {
      const s = new WebhookSink(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`);
      await expect(s.send(undefined, { id: "n1", message: "x" })).rejects.toThrow();
    } finally {
      close(srv);
    }
  });
});

describe("NtfySink", () => {
  it("posts the message to the topic path", async () => {
    let gotPath = "";
    let gotBody = "";
    let gotTitle = "";
    const srv = await startHTTP((req, body, res) => {
      gotPath = req.url ?? "";
      gotTitle = String(req.headers["title"] ?? "");
      gotBody = body;
      res.writeHead(200);
      res.end();
    });
    try {
      const s = new NtfySink(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/`, "nine-alerts", "Nine");
      await s.send(undefined, { id: "n2", message: "gap reported" });
      expect(gotPath).toBe("/nine-alerts");
      expect(gotBody).toBe("gap reported");
      expect(gotTitle).toBe("Nine");
    } finally {
      close(srv);
    }
  });
});

describe("Dispatcher", () => {
  it("fans out notification events to every sink", async () => {
    const got: Notification[] = [];
    const srv = await startHTTP((_req, body, res) => {
      const n = JSON.parse(body) as Notification;
      got.push(n);
      res.writeHead(204);
      res.end();
    });
    try {
      const d = newDispatcher([new WebhookSink(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`)]);
      expect(d.id()).not.toBe("");
      expect(d.types()).toEqual([EvNotification]);

      await d.handle(undefined, {
        seq: 7,
        agent_id: "goal-1",
        span_id: "t",
        type: EvNotification,
        payload: { id: "n9", message: "budget spent" },
      });
      expect(got).toEqual([{ id: "n9", agent_id: "goal-1", message: "budget spent" }]);
    } finally {
      close(srv);
    }
  });
});

// fakeSMTP is a minimal SMTP server capturing DATA bodies.
function startFakeSMTP(): Promise<{ srv: net.Server; bodies: string[]; addr: AddressInfo }> {
  const bodies: string[] = [];
  const srv = net.createServer((c) => {
    let inData = false;
    let data = "";
    const write = (s: string): void => {
      c.write(s);
    };
    write("220 fake SMTP\r\n");
    c.on("data", (buf: Buffer) => {
      const line = buf.toString("utf8");
      if (inData) {
        data += line;
        if (data.endsWith("\r\n.\r\n")) {
          inData = false;
          bodies.push(data.slice(0, -"\r\n.\r\n".length));
          data = "";
          write("250 ok\r\n");
        }
        return;
      }
      const cmd = line.trim().split(/\s+/)[0]?.toUpperCase() ?? "";
      switch (cmd) {
        case "EHLO":
        case "HELO":
          write("250-fake\r\n250 8BITMIME\r\n");
          break;
        case "MAIL":
        case "RCPT":
          write("250 ok\r\n");
          break;
        case "DATA":
          write("354 go\r\n");
          inData = true;
          break;
        case "QUIT":
          write("221 bye\r\n");
          c.end();
          break;
        default:
          write("250 ok\r\n");
      }
    });
  });
  return new Promise((resolve) =>
    srv.listen(0, "127.0.0.1", () => resolve({ srv, bodies, addr: srv.address() as AddressInfo })),
  );
}

describe("EmailSink", () => {
  it("sends a message with subject and recipient", async () => {
    const f = await startFakeSMTP();
    try {
      const s = new EmailSink({
        host: "127.0.0.1",
        port: f.addr.port,
        from: "nine@localhost",
        to: ["ops@localhost"],
        username: "",
        password: "",
        subject: "Nine",
      });
      await s.send(undefined, { id: "n3", message: "goal paused" });
      const body = f.bodies[0];
      expect(body).toBeDefined();
      expect(body).toContain("Subject: Nine");
      expect(body).toContain("goal paused");
      expect(body).toContain("To: ops@localhost");
    } finally {
      f.srv.close();
    }
  });
});

describe("sinksFromConfig", () => {
  it("builds the configured sinks and rejects unknown types", () => {
    const sinks = sinksFromConfig([
      { type: "webhook", url: "https://hooks.example/x", topic: "", title: "", smtp_host: "", smtp_port: 0, from: "", to: null, username: "", password: "" },
      { type: "ntfy", url: "https://ntfy.sh", topic: "nine", title: "Nine", smtp_host: "", smtp_port: 0, from: "", to: null, username: "", password: "" },
      { type: "email", url: "", topic: "", title: "", smtp_host: "smtp.example", smtp_port: 0, from: "a@b", to: ["c@d"], username: "", password: "" },
    ] satisfies NotificationSinkConfig[]);
    expect(sinks).toHaveLength(3);
    expect(() =>
      sinksFromConfig([
        { type: "carrier-pigeon", url: "", topic: "", title: "", smtp_host: "", smtp_port: 0, from: "", to: null, username: "", password: "" },
      ]),
    ).toThrow();
  });
});
