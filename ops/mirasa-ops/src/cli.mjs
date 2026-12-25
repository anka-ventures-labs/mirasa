/**
 * Main CLI dispatcher for `mirasa-ops` (Node 22+ ESM, zero external dependencies).
 * Implements the full operator workflow from §7.2 while keeping A1's `login`,
 * `sanitize`, `verify-export`, and `publish --pilot` 100% intact.
 */

import { grantAccountEntitlement } from "./accounts.mjs";
import {
  fetchJobDetail,
  fetchJobQueue,
  pullJob,
  transitionJob,
} from "./jobs.mjs";
import { rollbackListing, unpublishListing } from "./listings.mjs";
import { promptTokenFromStdin, storeOpsTokenInKeychain } from "./login.mjs";
import { publishJob, publishPilot } from "./publish.mjs";
import { decideReferral, listReferrals } from "./referrals.mjs";
import { sanitizeMediaDirectory } from "./sanitize.mjs";
import { verifyExportAsync } from "./verify-export.mjs";

const USAGE = `mirasa-ops — Mirasa operator CLI (§7.2)

Usage:
  mirasa-ops login [--token <tok>] [--account <name>]
  mirasa-ops sanitize <mediaDir> <outDir> [--json]
  mirasa-ops verify-export <buildDir> [--json]

  mirasa-ops queue [--state <status>] [--limit <n>] [--json]
  mirasa-ops show <jobId> [--json]
  mirasa-ops accept <jobId> [--revision <n>] [--note "..."] [--json]
  mirasa-ops reject <jobId> --reason "..." [--revision <n>] [--json]
  mirasa-ops ask <jobId> --question "..." [--revision <n>] [--json]
  mirasa-ops review <jobId> [--revision <n>] [--note "..."] [--json]
  mirasa-ops pull <jobId> [--dir ~/mirasa-jobs] [--revision <n>] [--skip-intake] [--json]

  mirasa-ops publish --pilot <buildDir> [--dry-run] [--slug <slug>] [--listing-key <uuid>]
                     [--site-id <id>] [--plan-status verified|estimated]
                     [--plan-title <title>] [--plan-checked-at <YYYY-MM-DD>]
                     [--source-commit <sha>] [--dossier <path>] [--json]
  mirasa-ops publish <jobId> <buildDir> [--plan verified|estimated] [--facts <f.json>]
                     [--dry-run] [--slug <slug>] [--title <title>] [--revision <n>]
                     [--site-id <id>] [--plan-title <title>] [--plan-checked-at <YYYY-MM-DD>]
                     [--source-commit <sha>] [--dossier <path>] [--json]

  mirasa-ops rollback <slug> --to <version> [--expected-current-version <n>] [--reason "..."] [--json]
  mirasa-ops unpublish <slug> --reason "..." [--json]

  mirasa-ops referrals [--held] [--status <status>] [--limit <n>] [--json]
  mirasa-ops referral approve|reject <refereeId> [--note "..."] [--json]
  mirasa-ops grant <accountId> tour_credit|chat_message <n> --reason "..." [--json]

Publishing a delivery-profile export (<build>/delivery) also needs --engine-installed <engine id>
once engine/<engine id>/ is on the tours host. --dry-run does not.

Common connection options:
  --api-url <url>          Ops API origin (or MIRASA_OPS_API_URL)
  --token <tok>            Ops bearer token (or MIRASA_OPS_TOKEN / macOS Keychain)
  --ingress-secret <sec>   Tailnet ingress secret (or MIRASA_OPS_INGRESS_SECRET)
  --account <name>         macOS Keychain account (default: default)
`;

const BOOLEAN_FLAGS = new Set([
  "dry-run",
  "json",
  "help",
  "held",
  "skip-intake",
]);

function parseArgs(argv) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = true;
        } else if (key === "pilot") {
          if (next && !next.startsWith("--")) {
            flags[key] = next;
            i += 1;
          } else {
            flags[key] = true;
          }
        } else if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg === "-h") {
      flags.help = true;
    } else {
      positionals.push(arg);
    }
  }

  return { positionals, flags };
}

function commonConnFlags(flags) {
  return {
    apiUrl: typeof flags["api-url"] === "string" ? flags["api-url"] : undefined,
    token: typeof flags.token === "string" ? flags.token : undefined,
    ingressSecret:
      typeof flags["ingress-secret"] === "string"
        ? flags["ingress-secret"]
        : undefined,
    account: typeof flags.account === "string" ? flags.account : "default",
    requestId:
      typeof flags["request-id"] === "string" ? flags["request-id"] : undefined,
  };
}

function parseOptionalInt(value) {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const parsed = Number.parseInt(String(value), 10);
  return Number.isInteger(parsed) ? parsed : undefined;
}

export async function runCli(
  argv,
  io = { stdout: process.stdout, stderr: process.stderr },
) {
  const { positionals, flags } = parseArgs(argv);
  const command = positionals[0];

  if (!command || flags.help) {
    io.stdout.write(USAGE);
    return command ? 0 : 1;
  }

  const conn = commonConnFlags(flags);

  try {
    if (command === "sanitize") {
      const mediaDir = positionals[1];
      const outDir = positionals[2];
      if (!mediaDir || !outDir) {
        io.stderr.write("Usage: mirasa-ops sanitize <mediaDir> <outDir>\n");
        return 1;
      }
      const result = sanitizeMediaDirectory(mediaDir, outDir);
      if (flags.json) {
        io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        io.stdout.write(
          `Sanitized ${result.photos.length} photo(s) and ${result.videos.length} video(s) into ${result.outDir}\n`,
        );
      }
      return 0;
    }

    if (command === "verify-export") {
      const buildDir = positionals[1];
      if (!buildDir) {
        io.stderr.write("Usage: mirasa-ops verify-export <buildDir>\n");
        return 1;
      }
      const result = await verifyExportAsync(buildDir);
      if (flags.json) {
        io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else if (result.ok) {
        io.stdout.write(
          `PASS: export verified (${result.summary.photoCount} clean photos, initial_bytes=${result.summary.initialBytes})\n`,
        );
      } else {
        io.stderr.write(
          `FAIL: export verification found ${result.errors.length} error(s):\n`,
        );
        for (const err of result.errors) {
          io.stderr.write(`  - ${err}\n`);
        }
      }
      return result.ok ? 0 : 1;
    }

    if (command === "login") {
      const account = conn.account;
      const token =
        typeof flags.token === "string"
          ? flags.token
          : await promptTokenFromStdin();

      if (!token) {
        io.stderr.write("No token provided.\n");
        return 1;
      }

      if (process.platform === "darwin") {
        storeOpsTokenInKeychain(token, account);
        io.stdout.write(
          `Stored ops token in macOS Keychain (service=mirasa-ops, account=${account}).\n`,
        );
      } else {
        io.stderr.write(
          "Non-macOS platform detected: export MIRASA_OPS_TOKEN in your environment instead of Keychain.\n",
        );
        return 1;
      }
      return 0;
    }

    if (command === "queue") {
      const result = await fetchJobQueue({
        ...conn,
        state:
          typeof flags.state === "string"
            ? flags.state
            : typeof flags.status === "string"
              ? flags.status
              : undefined,
        limit: parseOptionalInt(flags.limit),
      });
      if (flags.json) {
        io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        const att = result.attention || {};
        io.stdout.write(
          `QUEUE: ${result.jobs.length} job(s) | attention: >24h=${att.jobs_waiting_over_24h ?? 0}, held_referrals=${att.held_referrals ?? 0}, questions>72h=${att.unanswered_questions_over_72h ?? 0}, dead_outbox=${att.dead_outbox ?? 0}\n`,
        );
        for (const job of result.jobs) {
          io.stdout.write(
            `  ${job.id}  [${job.status}]  rev=${job.revision}  op=${job.operator ?? "-"}  media=${job.media_count}  building=${job.site_summary?.building ?? "-"}\n`,
          );
        }
      }
      return 0;
    }

    if (command === "show") {
      const jobId = positionals[1];
      if (!jobId) {
        io.stderr.write("Usage: mirasa-ops show <jobId>\n");
        return 1;
      }
      const result = await fetchJobDetail(jobId, conn);
      if (flags.json) {
        io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        const j = result.job;
        io.stdout.write(
          `JOB ${j.id}\n  status=${j.status} rev=${j.revision} operator=${j.operator ?? "-"} media=${result.media_inventory.length} events=${result.events.length}\n`,
        );
      }
      return 0;
    }

    if (
      command === "accept" ||
      command === "reject" ||
      command === "ask" ||
      command === "review"
    ) {
      const jobId = positionals[1];
      if (!jobId) {
        io.stderr.write(`Usage: mirasa-ops ${command} <jobId>\n`);
        return 1;
      }
      const reason =
        typeof flags.reason === "string" ? flags.reason : undefined;
      const question =
        typeof flags.question === "string" ? flags.question : undefined;
      const note = typeof flags.note === "string" ? flags.note : undefined;

      if (command === "reject" && !reason && !note) {
        io.stderr.write(
          'Usage: mirasa-ops reject <jobId> --reason "..."\n',
        );
        return 1;
      }
      if (command === "ask" && !question && !note) {
        io.stderr.write(
          'Usage: mirasa-ops ask <jobId> --question "..."\n',
        );
        return 1;
      }

      const result = await transitionJob(jobId, {
        ...conn,
        action: command,
        reason,
        question,
        note,
        expectedRevision: parseOptionalInt(flags.revision),
      });
      if (flags.json) {
        io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        io.stdout.write(
          `TRANSITIONED: job=${result.job_id} ${result.from_status} -> ${result.to_status} rev=${result.revision} hold_released=${Boolean(result.hold_released)}\n`,
        );
      }
      return 0;
    }

    if (command === "pull") {
      const jobId = positionals[1];
      if (!jobId) {
        io.stderr.write(
          "Usage: mirasa-ops pull <jobId> [--dir ~/mirasa-jobs]\n",
        );
        return 1;
      }
      const result = await pullJob(jobId, {
        ...conn,
        dir: typeof flags.dir === "string" ? flags.dir : undefined,
        expectedRevision: parseOptionalInt(flags.revision),
        expiresInSeconds: parseOptionalInt(flags.expires),
        skipIntake: Boolean(flags["skip-intake"]),
        pythonBin: typeof flags.python === "string" ? flags.python : undefined,
      });
      if (flags.json) {
        io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        io.stdout.write(
          `PULLED: job=${result.job_id} status=${result.status} rev=${result.revision} dir=${result.jobDir} downloaded=${result.downloaded.length} sanitized_photos=${result.sanitized.photoCount} sanitized_videos=${result.sanitized.videoCount}\n`,
        );
        if (result.intake) {
          io.stdout.write(
            `INTAKE: step=${result.intake.step} missing=${JSON.stringify(result.intake.missing)} conflicts=${JSON.stringify(result.intake.conflicts)} request_if_available=${JSON.stringify(result.intake.request_if_available)}\n`,
          );
        }
        io.stdout.write("NEXT MANUAL COMMANDS (AGENTS.md):\n");
        for (const cmd of result.nextCommands) {
          io.stdout.write(`  ${cmd}\n`);
        }
      }
      return 0;
    }

    if (command === "publish") {
      // Preserve A1 `publish --pilot <buildDir>` 100% intact
      if (flags.pilot) {
        const buildDir =
          typeof flags.pilot === "string" ? flags.pilot : positionals[1];
        if (!buildDir) {
          io.stderr.write("Missing <buildDir> for publish --pilot\n");
          return 1;
        }

        const result = await publishPilot({
          ...conn,
          buildDir,
          dryRun: Boolean(flags["dry-run"]),
          slug: typeof flags.slug === "string" ? flags.slug : undefined,
          engineInstalled: flags["engine-installed"],
          listingKey:
            typeof flags["listing-key"] === "string"
              ? flags["listing-key"]
              : undefined,
          siteId:
            typeof flags["site-id"] === "string" ? flags["site-id"] : undefined,
          planStatus:
            typeof flags["plan-status"] === "string"
              ? flags["plan-status"]
              : typeof flags.plan === "string"
                ? flags.plan
                : undefined,
          planTitle:
            typeof flags["plan-title"] === "string"
              ? flags["plan-title"]
              : undefined,
          planCheckedAt:
            typeof flags["plan-checked-at"] === "string"
              ? flags["plan-checked-at"]
              : undefined,
          sourceCommit:
            typeof flags["source-commit"] === "string"
              ? flags["source-commit"]
              : undefined,
          dossierPath:
            typeof flags.dossier === "string" ? flags.dossier : undefined,
        });

        if (flags.json) {
          io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else if (result.dryRun) {
          io.stdout.write(
            `DRY-RUN PASS: slug=${result.slug} site_id=${result.site_id} bundle_sha256=${result.bundle_sha256} files=${result.file_count} photos=${result.photo_count} initial_bytes=${result.initial_bytes}\n`,
          );
        } else {
          io.stdout.write(
            `PUBLISHED: slug=${result.slug} bundle_id=${result.bundle_id} version=${result.version} bundle_sha256=${result.bundle_sha256} idempotent=${Boolean(result.idempotent)}\n`,
          );
        }
        return 0;
      }

      // Full job publish: `mirasa-ops publish <jobId> <buildDir> [--plan verified|estimated] [--facts f.json] [--dry-run]`
      const jobId = positionals[1];
      const buildDir = positionals[2];
      if (!jobId || !buildDir) {
        io.stderr.write(
          "Usage: mirasa-ops publish <jobId> <buildDir> [--plan verified|estimated] [--facts f.json] [--dry-run]\n" +
            "   or: mirasa-ops publish --pilot <buildDir> [--dry-run]\n",
        );
        return 1;
      }

      const result = await publishJob({
        ...conn,
        jobId,
        buildDir,
        dryRun: Boolean(flags["dry-run"]),
        engineInstalled: flags["engine-installed"],
        slug: typeof flags.slug === "string" ? flags.slug : undefined,
        title: typeof flags.title === "string" ? flags.title : undefined,
        expectedRevision: parseOptionalInt(flags.revision),
        listingKey:
          typeof flags["listing-key"] === "string"
            ? flags["listing-key"]
            : undefined,
        siteId:
          typeof flags["site-id"] === "string" ? flags["site-id"] : undefined,
        planStatus:
          typeof flags.plan === "string"
            ? flags.plan
            : typeof flags["plan-status"] === "string"
              ? flags["plan-status"]
              : undefined,
        planTitle:
          typeof flags["plan-title"] === "string"
            ? flags["plan-title"]
            : undefined,
        planCheckedAt:
          typeof flags["plan-checked-at"] === "string"
            ? flags["plan-checked-at"]
            : undefined,
        planSheet:
          typeof flags["plan-sheet"] === "string"
            ? flags["plan-sheet"]
            : undefined,
        planStack:
          typeof flags["plan-stack"] === "string"
            ? flags["plan-stack"]
            : undefined,
        sourceCommit:
          typeof flags["source-commit"] === "string"
            ? flags["source-commit"]
            : undefined,
        factsPath: typeof flags.facts === "string" ? flags.facts : undefined,
        dossierPath:
          typeof flags.dossier === "string" ? flags.dossier : undefined,
      });

      if (flags.json) {
        io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else if (result.dryRun) {
        io.stdout.write(
          `DRY-RUN PASS: job=${result.job_id} site_id=${result.site_id} bundle_sha256=${result.bundle_sha256} files=${result.file_count} photos=${result.photo_count} initial_bytes=${result.initial_bytes}\n`,
        );
      } else {
        io.stdout.write(
          `PUBLISHED: job=${result.job_id} slug=${result.slug} listing_id=${result.listing_id} bundle_id=${result.bundle_id} version=${result.bundle_version} credit_settled=${Boolean(result.credit_settled)} idempotent=${Boolean(result.idempotent)}\n`,
        );
      }
      return 0;
    }

    if (command === "rollback") {
      const slug = positionals[1];
      if (!slug || !flags.to) {
        io.stderr.write("Usage: mirasa-ops rollback <slug> --to <version>\n");
        return 1;
      }
      const result = await rollbackListing(slug, {
        ...conn,
        toVersion: flags.to,
        expectedCurrentVersion: parseOptionalInt(
          flags["expected-current-version"],
        ),
        reason: typeof flags.reason === "string" ? flags.reason : undefined,
      });
      if (flags.json) {
        io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        io.stdout.write(
          `ROLLED BACK: slug=${result.slug} bundle_version=${result.bundle_version} bundle_id=${result.bundle_id} dossier_version=${result.dossier_version}\n`,
        );
      }
      return 0;
    }

    if (command === "unpublish") {
      const slug = positionals[1];
      const reason = typeof flags.reason === "string" ? flags.reason : undefined;
      if (!slug || !reason) {
        io.stderr.write(
          'Usage: mirasa-ops unpublish <slug> --reason "..."\n',
        );
        return 1;
      }
      const result = await unpublishListing(slug, {
        ...conn,
        reason,
      });
      if (flags.json) {
        io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        io.stdout.write(
          `UNPUBLISHED: slug=${result.slug} status=${result.status} withdrawn_bundles=${result.withdrawn_bundle_ids.length} purged_objects=${result.purged_objects}\n`,
        );
      }
      return 0;
    }

    if (command === "referrals") {
      const result = await listReferrals({
        ...conn,
        held: Boolean(flags.held),
        status: typeof flags.status === "string" ? flags.status : undefined,
        limit: parseOptionalInt(flags.limit),
      });
      if (flags.json) {
        io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        io.stdout.write(
          `REFERRALS: ${result.referrals.length} row(s) (held_count=${result.held_count})\n`,
        );
        for (const r of result.referrals) {
          io.stdout.write(
            `  referee=${r.referee_id} referrer=${r.referrer_id} [${r.status}] reason=${r.hold_reason ?? "-"}\n`,
          );
        }
      }
      return 0;
    }

    if (command === "referral") {
      const decision = positionals[1];
      const refereeId = positionals[2];
      if (
        (decision !== "approve" && decision !== "reject") ||
        !refereeId
      ) {
        io.stderr.write(
          "Usage: mirasa-ops referral approve|reject <refereeId> [--note \"...\"]\n",
        );
        return 1;
      }
      const result = await decideReferral(decision, refereeId, {
        ...conn,
        note: typeof flags.note === "string" ? flags.note : undefined,
        reason: typeof flags.reason === "string" ? flags.reason : undefined,
      });
      if (flags.json) {
        io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        io.stdout.write(
          `REFERRAL DECIDED: referee=${result.referee_id} status=${result.status} referrer=${result.referrer_id} source=${result.source}\n`,
        );
      }
      return 0;
    }

    if (command === "grant") {
      const accountId = positionals[1];
      const kind = positionals[2];
      const amount = positionals[3];
      const reason =
        typeof flags.reason === "string"
          ? flags.reason
          : typeof flags.note === "string"
            ? flags.note
            : undefined;
      if (!accountId || !kind || !amount || !reason) {
        io.stderr.write(
          'Usage: mirasa-ops grant <accountId> tour_credit|chat_message <n> --reason "..."\n',
        );
        return 1;
      }
      const result = await grantAccountEntitlement(accountId, kind, amount, {
        ...conn,
        reason,
      });
      if (flags.json) {
        io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        io.stdout.write(
          `GRANTED: account=${result.account_id} kind=${result.kind} amount=${result.amount} available=${result.available} key=${result.ledger_key}\n`,
        );
      }
      return 0;
    }

    io.stderr.write(`Unknown command: ${command}\n\n${USAGE}`);
    return 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.stderr.write(`ERROR: ${message}\n`);
    return 1;
  }
}
