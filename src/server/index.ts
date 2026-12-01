import { timingSafeEqual } from "node:crypto";
import { db, statements } from "#common/db";
import { env, optionalEnv } from "#common/env";
import { applyRunUpdate, parseRows, parseRunUpdate } from "#common/ingest";
import { decodeReplay } from "#common/codec";
import { fetchObject } from "#common/s3";
import { backupDb } from "#common/backup";

// lets a scraper on another machine add rows. disabled unless INGEST_TOKEN is set
const INGEST_TOKEN = optionalEnv.INGEST_TOKEN;

const authorized = (req: Request) => {
  if (!INGEST_TOKEN) return false;
  const got = Buffer.from(req.headers.get("authorization") ?? "");
  const want = Buffer.from(`Bearer ${INGEST_TOKEN}`);
  return got.length === want.length && timingSafeEqual(got, want);
};

const allIds = db.prepare<{ id: string }, []>(`SELECT id FROM "replays"`);
const insertMany = db.transaction((rows: NonNullable<ReturnType<typeof parseRows>>) => {
  for (const r of rows)
    statements.insertReplay.run(r.id, r.p1_uid, r.p2_uid, r.timestamp, r.format, r.size);
});

const replayCount = db.prepare<{ n: number; bytes: number }, []>(
  `SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM "replays"`,
);

const RUN_STALE_MS = 10 * 60_000;

const scrapeStatus = () => {
  statements.expireRuns.run(Date.now() - RUN_STALE_MS);
  const { n: replays, bytes } = replayCount.get()!;
  const latest = statements.latestRun.get();
  if (!latest) return { status: "never" as const, replays, bytes };
  const lastSuccess = statements.latestSuccess.get();
  return {
    replays,
    bytes,
    status: latest.status,
    started_at: latest.started_at,
    finished_at: latest.finished_at,
    inserted: latest.inserted,
    last_success_at: lastSuccess?.finished_at ?? null,
  };
};

// the home page is rendered on the server so the stats are in the html on first paint.
// times are relative because the server does not know the visitor's time zone
const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
const UNITS = [
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
] as const;

const ago = (ms: number) => {
  const diff = ms - Date.now();
  for (const [unit, size] of UNITS)
    if (Math.abs(diff) >= size || unit === "minute")
      return rtf.format(Math.round(diff / size), unit);
  return "";
};

const time = (ms: number) => `<time datetime="${new Date(ms).toISOString()}">${ago(ms)}</time>`;

const statusText = (s: ReturnType<typeof scrapeStatus>) => {
  if (s.status === "never") return "No scrapes yet";
  if (s.status === "running")
    return `Scrape in progress, started ${time(s.started_at)} (${s.inserted.toLocaleString("en-US")} new so far)`;
  if (s.status === "ok") return `Last scraped ${time(s.finished_at!)}`;
  const failed = `Last scrape failed ${time(s.finished_at ?? s.started_at)}`;
  return s.last_success_at
    ? `${failed}. Last successful scrape ${time(s.last_success_at)}`
    : failed;
};

const homeTemplate = await Bun.file(new URL("./site/index.html", import.meta.url)).text();

const home = () => {
  const s = scrapeStatus();
  const html = homeTemplate
    .replace("{{status}}", statusText(s))
    .replace("{{status_kind}}", s.status)
    .replace("{{replays}}", s.replays.toLocaleString("en-US"))
    .replace(
      "{{gb}}",
      (s.bytes / 1e9).toLocaleString("en-US", {
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      }),
    );
  return new Response(html, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" },
  });
};

const server = Bun.serve({
  routes: {
    "/": home,
    "/users/:user": (ctx) => {
      const user = ctx.params.user;
      const replays = statements.fromUser.all(user);
      return Response.json(replays);
    },
    "/replay/:id": async (ctx) => {
      const id = ctx.params.id;
      if (!statements.getReplay.get(id)) return new Response("not found", { status: 404 });
      return Response.json(decodeReplay(await fetchObject(id)));
    },
    "/replay/:id/exists": async (ctx) => {
      return Response.json({ exists: !!statements.getReplay.get(ctx.params.id) });
    },
    "/codec/dict-v1.bin": new Response(
      Bun.file(new URL("../common/codec-dict-v1.bin", import.meta.url)),
    ),
    "/ingest/ids": {
      GET: (req) => {
        if (!authorized(req)) return new Response("unauthorized", { status: 401 });
        return Response.json(allIds.all().map((r) => r.id));
      },
    },
    "/ingest": {
      POST: async (req) => {
        if (!authorized(req)) return new Response("unauthorized", { status: 401 });
        const rows = parseRows(await req.json().catch(() => null));
        if (!rows) return new Response("bad rows", { status: 400 });
        insertMany(rows);
        return Response.json({ inserted: rows.length });
      },
    },
    "/ingest/run": {
      POST: (req) => {
        if (!authorized(req)) return new Response("unauthorized", { status: 401 });
        return Response.json(statements.startRun.get(Date.now()));
      },
    },
    "/ingest/run/:id": {
      POST: async (req) => {
        if (!authorized(req)) return new Response("unauthorized", { status: 401 });
        const id = Number(req.params.id);
        const update = parseRunUpdate(await req.json().catch(() => null));
        if (!Number.isSafeInteger(id) || !update)
          return new Response("bad update", { status: 400 });
        applyRunUpdate(statements, id, update);
        if (update.status !== "running")
          backupDb().catch((e) => console.error(`db backup failed: ${e}`));
        return Response.json({ ok: true });
      },
    },
    "/status": () => Response.json(scrapeStatus()),
    "/replays": () => {
      const replays = statements.allReplays.all();
      return Response.json(replays);
    },
  },

  port: env.PORT,
  development: process.env.NODE_ENV === "development",
});

console.log(`live at http://localhost:${env.PORT}`);
