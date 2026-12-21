// "Use Claude" runs Anthropic's own `claude` program (Claude Code) in print
// mode, so your Claude plan signs in there. Opensky never reads its login.
// The program gets no tools, only the screen and your request, and answers
// with JSON that the normal desktop checks then validate.
const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const { homedir, tmpdir } = require("node:os");
const { delimiter, join } = require("node:path");
const { randomUUID } = require("node:crypto");
const { WhisperGateway } = require("./vercel");
const { instructions } = require("./realtime");
const { desktopTool } = require("./zoom");

// shortcut: Windows needs claude.exe (the native installer); npm's claude.cmd
// can't start without a shell, and we never use one. Upgrade if people ask.
function findClaude(env = process.env, exists = existsSync) {
  const win = process.platform === "win32";
  const file = win ? "claude.exe" : "claude";
  const home = env.USERPROFILE || env.HOME || homedir();
  const dirs = [
    ...(env.PATH || env.Path || "").split(delimiter).filter(Boolean),
    join(home, ".local", "bin"),
    ...(win ? [] : ["/usr/local/bin", "/opt/homebrew/bin"]),
  ];
  return dirs.map((d) => join(d, file)).find((p) => exists(p)) || null;
}

// Only what the program needs to find its own login. No API keys: a key in
// the environment would bill the API instead of your plan (rule AI-5).
const keep =
  /^(PATH|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|SYSTEMDRIVE|TEMP|TMP|TMPDIR|LANG|LC_ALL|XDG_[A-Z_]+|CLAUDE_CONFIG_DIR|HTTPS?_PROXY|NO_PROXY|SSL_CERT_FILE|NODE_EXTRA_CA_CERTS)$/i;
function cleanEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) => keep.test(k)));
}

function block(part) {
  if (part.type === "text") return { type: "text", text: part.text };
  const m = /^data:(image\/(?:jpeg|png));base64,([a-zA-Z0-9+/]+={0,2})$/.exec(
    part.image_url?.url ?? "",
  );
  if (!m) throw Error("Unsupported picture.");
  return {
    type: "image",
    source: { type: "base64", media_type: m[1], data: m[2] },
  };
}
// The program takes one message, so the chat so far becomes labelled parts.
function flatten(messages) {
  const system = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n");
  const content = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "tool")
      content.push({
        type: "text",
        text: "Result of your actions: " + m.content,
      });
    else if (m.role === "assistant")
      content.push({
        type: "text",
        text:
          "You answered: " +
          (m.tool_calls?.[0]?.function.arguments ?? m.content),
      });
    else if (typeof m.content === "string")
      content.push({ type: "text", text: "User: " + m.content });
    else content.push(...m.content.map(block));
  }
  return { system, content };
}

function schema(client) {
  const steps = desktopTool(client).parameters.properties.steps;
  return JSON.stringify({
    type: "object",
    properties: {
      reply: { type: "string" },
      note: { type: "string", maxLength: 60 },
      steps,
    },
    required: ["reply"],
  });
}

const failures = [
  [
    /log ?in|auth|sign/i,
    "Sign in to Claude Code: run claude in a terminal, then /login.",
  ],
  [
    /limit|usage|quota|credit/i,
    "Your Claude plan limit is reached. Try again later.",
  ],
];
function failure(text) {
  return (
    failures.find(([re]) => re.test(text))?.[1] ??
    "Claude Code failed. Check that it works in a terminal."
  );
}

// Runs one request. Resolves with the parsed `result` event.
function run(file, args, input, env, signal, launch = spawn) {
  return new Promise((resolve, reject) => {
    const child = launch(file, args, {
      cwd: tmpdir(),
      env,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let out = "";
    let done = false;
    const end = (fn, v) => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", stop);
      fn(v);
    };
    const stop = () => {
      child.kill();
      end(reject, signal.reason ?? Error("Cancelled."));
    };
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop);
    child.stdout.on("data", (d) => {
      out += d;
      if (out.length > 4e6) {
        child.kill();
        end(reject, Error("Claude Code returned too much."));
      }
    });
    child.on("error", () =>
      end(reject, Error("Install Claude Code and sign in, then try again.")),
    );
    child.on("close", () => {
      const last = out
        .split("\n")
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {}
        })
        .filter((e) => e?.type === "result")
        .at(-1);
      if (!last) end(reject, Error(failure("")));
      else if (last.is_error) end(reject, Error(failure(String(last.result))));
      else end(resolve, last);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(
      JSON.stringify({
        type: "user",
        message: { role: "user", content: input },
      }) + "\n",
    );
  });
}

// Asks the program itself who is signed in. Never reads its files.
function ask(args, { env, launch = spawn, timeout = 15000, exists } = {}) {
  const file = findClaude(env, exists);
  if (!file)
    return Promise.reject(Error("Install Claude Code, then try again."));
  return new Promise((resolve) => {
    const child = launch(file, args, {
      cwd: tmpdir(),
      env: cleanEnv(env),
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
      timeout,
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("error", () => resolve(""));
    child.on("close", () => resolve(out));
  });
}
async function claudeAccount(login, options) {
  const status = async () => {
    try {
      return (
        JSON.parse(await ask(["auth", "status"], options)).loggedIn === true
      );
    } catch (e) {
      if (/Install/.test(e.message)) throw e;
      return false;
    }
  };
  if (await status()) return true;
  if (!login) return false;
  // The program opens its own sign-in page in the browser.
  await ask(["auth", "login"], { ...options, timeout: 180000 });
  return status();
}

// Short names the program accepts. They follow its newest model of each kind.
const claudeModels = [
  { id: "sonnet", name: "Claude Sonnet" },
  { id: "opus", name: "Claude Opus" },
  { id: "haiku", name: "Claude Haiku" },
];

class ClaudeCode extends WhisperGateway {
  static label = "Claude";
  // The base class sends its payload through this. Hand the messages over.
  payload(messages, dialogue) {
    return { messages, dialogue };
  }
  async complete(_url, init) {
    const { messages, dialogue } = JSON.parse(init.body);
    const file = this.program ?? findClaude();
    if (!file) throw Error("Install Claude Code and sign in, then try again.");
    const { system, content } = flatten(messages);
    const args = [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--tools",
      "",
      "--strict-mcp-config",
      "--disable-slash-commands",
      "--no-session-persistence",
      "--setting-sources",
      "local",
      "--permission-mode",
      "default",
      "--json-schema",
      schema(this),
      "--system-prompt",
      (system || instructions) +
        " You are not a coding agent and have no tools. Opensky carries out the steps you return, so never say you can't act. For any request to open, click, type or scroll, always return those steps." +
        ' Reply as JSON: "reply" is your answer to the user.' +
        (dialogue
          ? ""
          : ' Put actions in "steps"; leave it out when none are needed. With steps, also set "note": under seven words, present tense, what you are doing, like "Going to the Settings tab".'),
      ...(this.model ? ["--model", this.model] : []),
    ];
    const result = await run(
      file,
      args,
      content,
      cleanEnv(this.env),
      init.signal,
      this.launch,
    );
    const out = result.structured_output ?? {};
    const steps = dialogue ? null : out.steps;
    return {
      ok: true,
      message: steps?.length
        ? {
            role: "assistant",
            ...(typeof out.note === "string" && {
              note: out.note.slice(0, 60),
            }),
            content: null,
            tool_calls: [
              {
                id: randomUUID(),
                type: "function",
                function: {
                  name: desktopTool(this).name,
                  arguments: JSON.stringify({ steps }),
                },
              },
            ],
          }
        : {
            role: "assistant",
            content: typeof out.reply === "string" ? out.reply : "",
          },
    };
  }
  read(res) {
    return res.message;
  }
  failure(error) {
    return error.message;
  }
}
module.exports = {
  ClaudeCode,
  claudeAccount,
  claudeModels,
  findClaude,
  cleanEnv,
  flatten,
};
