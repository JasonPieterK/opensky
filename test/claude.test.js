const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { ClaudeCode, findClaude, cleanEnv, flatten } = require("../app/claude");

function fake(result, seen = {}) {
  return (file, args, options) => {
    Object.assign(seen, { file, args, options });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdin = new PassThrough();
    child.stdin.on("data", (d) => (seen.input = JSON.parse(d)));
    child.kill = () => (seen.killed = true);
    setImmediate(() => {
      child.stdout.end(JSON.stringify({ type: "result", ...result }) + "\n");
      child.emit("close");
    });
    return child;
  };
}
const make = (launch) => {
  const c = new ClaudeCode("", {
    model: "sonnet",
    launch,
    program: "/bin/claude",
    tr: (t) => t,
  });
  return c;
};
const call = (c, messages, dialogue = false) =>
  c.complete("", {
    body: JSON.stringify(c.payload(messages, dialogue)),
    signal: new AbortController().signal,
  });
const shot = "data:image/png;base64,AAAA";
const ask = [
  { role: "system", content: "S" },
  {
    role: "user",
    content: [
      { type: "text", text: "click ok" },
      { type: "image_url", image_url: { url: shot } },
    ],
  },
];

test("steps become one desktop tool call; no tools, no shell, no keys", async () => {
  const seen = {};
  process.env.ANTHROPIC_API_KEY = "sk-secret";
  const steps = [{ action: "wait", ms: 100 }];
  const c = make(fake({ structured_output: { reply: "ok", steps } }, seen));
  const { message } = await call(c, ask);
  assert.deepStrictEqual(JSON.parse(message.tool_calls[0].function.arguments), {
    steps,
  });
  assert.strictEqual(seen.options.shell, false);
  assert.strictEqual(seen.args[seen.args.indexOf("--tools") + 1], "");
  assert.ok(!("ANTHROPIC_API_KEY" in seen.options.env));
  assert.strictEqual(seen.input.message.content[1].source.data, "AAAA");
  delete process.env.ANTHROPIC_API_KEY;
});

test("plain reply, and dialogue never returns steps", async () => {
  const out = { reply: "Hi", steps: [{ action: "wait", ms: 1 }] };
  const c = make(fake({ structured_output: out }));
  assert.strictEqual((await call(c, ask, true)).message.content, "Hi");
});

test("login and limit failures give fixed messages", async () => {
  const bad = (result) => call(make(fake({ is_error: true, result })), ask);
  await assert.rejects(
    bad("Not logged in · Please run /login"),
    /Sign in to Claude Code/,
  );
  await assert.rejects(bad("Usage limit reached"), /plan limit/);
  await assert.rejects(bad("secret trace"), (e) => !/secret/.test(e.message));
});

test("abort kills the program", async () => {
  const seen = {};
  const c = make(fake({}, seen));
  const ctl = new AbortController();
  ctl.abort();
  await assert.rejects(
    c.complete("", {
      body: JSON.stringify(c.payload(ask, false)),
      signal: ctl.signal,
    }),
  );
  assert.ok(seen.killed);
});

test("rejects a picture that isn't an inline PNG or JPEG", () => {
  assert.throws(() =>
    flatten([
      {
        role: "user",
        content: [{ type: "image_url", image_url: { url: "https://x/y.png" } }],
      },
    ]),
  );
});

test("finds the program on PATH; env keeps no keys", () => {
  assert.strictEqual(
    findClaude({ PATH: "/a:/b" }, (p) => p === "/b/claude"),
    process.platform === "win32" ? null : "/b/claude",
  );
  assert.deepStrictEqual(cleanEnv({ PATH: "x", OPENAI_API_KEY: "k" }), {
    PATH: "x",
  });
});

test("account check asks the program; sign-in only when asked", async () => {
  const { claudeAccount } = require("../app/claude");
  const calls = [];
  let signed = false;
  const launch = (file, args) => {
    calls.push(args.join(" "));
    if (args[1] === "login") signed = true;
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    setImmediate(() => {
      child.stdout.end(JSON.stringify({ loggedIn: signed }));
      child.emit("close");
    });
    return child;
  };
  const env = { PATH: "/b" };
  if (process.platform === "win32") return;
  const exists = (p) => p === "/b/claude";
  assert.strictEqual(
    await claudeAccount(false, { env, launch, exists }),
    false,
  );
  assert.deepStrictEqual(calls, ["auth status"]);
  assert.strictEqual(await claudeAccount(true, { env, launch, exists }), true);
  assert.deepStrictEqual(calls.slice(1), [
    "auth status",
    "auth login",
    "auth status",
  ]);
});

test("a second round keeps the first answer in the history", async () => {
  const outs = [
    {
      structured_output: {
        reply: "ok",
        note: "Opening Chrome",
        steps: [{ action: "open", text: "chrome", effect: "none" }],
      },
    },
    { structured_output: { reply: "Chrome is open." } },
  ];
  let n = 0;
  const answers = [];
  const shown = [];
  const stays = [];
  const c = new ClaudeCode("", {
    model: "sonnet",
    program: "/bin/claude",
    preferences: "",
    launch: fake(outs[0]) && ((...args) => fake(outs[n++])(...args)),
    arm() {},
    cancel() {},
    status: (t) => shown.push(t),
    showStop: (stay) => {
      stays.push(stay);
      return async () => {};
    },
    frame: async () => "data:image/jpeg;base64,AA==",
    act: async () => "Opened",
    error: assert.fail,
    done: (a) => answers.push(a),
  });
  await c.ask("open Chrome");
  assert.deepStrictEqual(answers, ["Chrome is open."]);
  // The bar shows what is happening, and stays while the steps run.
  assert.ok(shown.includes("Opening Chrome"));
  assert.deepStrictEqual(stays, [true, true]);
});
