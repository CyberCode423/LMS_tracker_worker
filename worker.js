/**
 * UMT LMS 24/7 Auto-Sync & Notification Cloudflare Worker
 *
 * Features:
 * 1. CORS Proxy for UMT LMS Assignment Tracker Web App (`/?url=<LMS_CALENDAR_URL>`)
 * 2. 24/7 Background Sync via Cloudflare Cron Triggers (runs even when browser is closed)
 * 3. Instant Push Notifications to Web/Phone via ntfy.sh AND/OR Telegram Bot
 * 4. Manual Test Endpoint (`/test-sync`)
 *
 * Required Cloudflare Worker Settings:
 * - KV Namespace Binding:
 *     Variable name: LMS_KV
 * - Environment Variables:
 *     LMS_URL            -> Your UMT LMS Calendar export URL (export_execute.php?...)
 *     NTFY_TOPIC         -> (Optional, for Web/Phone Push) Your unique ntfy.sh topic name
 *     TELEGRAM_BOT_TOKEN -> (Optional, for Telegram) BotFather HTTP API token
 *     TELEGRAM_CHAT_ID   -> (Optional, for Telegram) Your numeric Telegram user ID
 */

export default {
  // 1. HTTP Handler (Web Dashboard Proxy + Manual Test Route)
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Handle CORS preflight requests
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
        },
      });
    }

    // Manual test endpoint: https://<your-worker>.workers.dev/test-sync
    if (url.pathname === "/test-sync") {
      const result = await checkLmsAndNotify(env);
      return new Response(JSON.stringify(result, null, 2), {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Access-Control-Allow-Origin": "*",
        },
      });
    }

    // CORS Proxy for the Web Dashboard: https://<your-worker>.workers.dev/?url=<encoded_ics_url>
    const targetUrl = url.searchParams.get("url");
    if (!targetUrl) {
      return new Response(
        "UMT LMS Auto-Sync Worker is active!\n\n" +
          "- Dashboard Proxy: /?url=<UMT_CALENDAR_URL>\n" +
          "- Manual Sync Test: /test-sync",
        { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" } }
      );
    }

    try {
      const response = await fetch(targetUrl, {
        headers: { "User-Agent": "UMT-LMS-Tracker-Worker/1.0" },
      });

      if (!response.ok) {
        return new Response(`Upstream LMS error: ${response.status}`, {
          status: response.status,
          headers: { "Access-Control-Allow-Origin": "*" },
        });
      }

      const data = await response.text();
      return new Response(data, {
        status: 200,
        headers: {
          "Content-Type": "text/calendar; charset=utf-8",
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "no-cache, no-store, must-revalidate",
        },
      });
    } catch (err) {
      return new Response("Error fetching calendar: " + err.message, {
        status: 500,
        headers: { "Access-Control-Allow-Origin": "*" },
      });
    }
  },

  // 2. 24/7 Background Cron Trigger Handler
  async scheduled(event, env, ctx) {
    ctx.waitUntil(checkLmsAndNotify(env));
  },
};

/**
 * Fetches UMT LMS .ics feed, compares with KV storage,
 * and sends push notifications for newly added upcoming assignments.
 */
async function checkLmsAndNotify(env) {
  if (!env.LMS_URL) {
    return { ok: false, error: "LMS_URL environment variable is missing." };
  }
  if (!env.LMS_KV) {
    return { ok: false, error: "LMS_KV namespace binding is missing." };
  }

  const hasNtfy = Boolean(env.NTFY_TOPIC);
  const hasTelegram = Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID);

  if (!hasNtfy && !hasTelegram) {
    return {
      ok: false,
      error: "Set either NTFY_TOPIC (for Web Push) or TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID.",
    };
  }

  try {
    const res = await fetch(env.LMS_URL, {
      headers: { "User-Agent": "UMT-LMS-Tracker-Worker/1.0" },
    });
    if (!res.ok) {
      return { ok: false, error: `Failed to fetch LMS calendar (HTTP ${res.status})` };
    }

    const icsText = await res.text();
    const events = parseICS(icsText);

    // Load previously seen assignment UIDs from Cloudflare KV
    const savedRaw = await env.LMS_KV.get("seen_uids");
    const seenUids = new Set(savedRaw ? JSON.parse(savedRaw) : []);

    const now = new Date();
    const newAssignments = [];

    for (const ev of events) {
      if (!ev.uid) continue;

      if (!seenUids.has(ev.uid)) {
        seenUids.add(ev.uid);

        // Notify only for upcoming (future) assignments/quizzes
        if (ev.dueDate && ev.dueDate > now) {
          const pkTime = ev.dueDate.toLocaleString("en-PK", {
            timeZone: "Asia/Karachi",
            dateStyle: "medium",
            timeStyle: "short",
          });

          const courseLine = ev.course ? `Course: ${ev.course}\n` : "";

          if (hasNtfy) {
            await sendNtfy(
              env.NTFY_TOPIC,
              `New UMT Assignment: ${ev.summary}`,
              `${courseLine}Due: ${pkTime}\nOpen UMT LMS to submit.`
            );
          }

          if (hasTelegram) {
            const tgMsg =
              `🚨 *New UMT LMS Assignment!*\n\n` +
              `📌 *Title:* ${escapeMarkdown(ev.summary)}\n` +
              (ev.course ? `📚 *Course:* ${escapeMarkdown(ev.course)}\n` : "") +
              `⏰ *Due:* ${pkTime}\n\n` +
              `🔗 https://lms.umt.edu.pk`;
            await sendTelegram(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID, tgMsg);
          }

          newAssignments.push({ title: ev.summary, due: pkTime });
        }
      }
    }

    // Save updated UIDs back to KV
    await env.LMS_KV.put("seen_uids", JSON.stringify([...seenUids]));

    return {
      ok: true,
      totalEventsParsed: events.length,
      newNotificationsSent: newAssignments.length,
      newAssignments,
      checkedAt: new Date().toISOString(),
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * Lightweight RFC 5545 iCalendar (.ics) parser for Moodle / UMT LMS feeds
 */
function parseICS(text) {
  const unfolded = text.replace(/\r?\n[ \t]/g, "");
  const blocks = unfolded.split("BEGIN:VEVENT").slice(1);

  return blocks.map((block) => {
    const getField = (name) => {
      const match = block.match(new RegExp(`^${name}(?:;[^:]*)?:([^\r\n]+)`, "m"));
      return match ? match[1].trim() : null;
    };

    const uid = getField("UID");
    const summary = (getField("SUMMARY") || "Untitled Assignment")
      .replace(/\\,/g, ",")
      .replace(/\\;/g, ";")
      .replace(/\\n/gi, " ");
    const course = (getField("CATEGORIES") || "").replace(/\\,/g, ",");
    const dtRaw = getField("DTEND") || getField("DTSTART");
    const dueDate = parseIcsDate(dtRaw);

    return { uid, summary, course, dueDate };
  });
}

function parseIcsDate(str) {
  if (!str) return null;
  const m = str.match(/(\d{4})(\d{2})(\d{2})T?(\d{2})?(\d{2})?(\d{2})?(Z)?/);
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4] || "23"}:${m[5] || "59"}:${m[6] || "00"}${m[7] ? "Z" : ""}`;
  const d = new Date(iso);
  return isNaN(d.getTime()) ? null : d;
}

/**
 * Sends instant Web & Mobile Push Notification via ntfy.sh
 */
async function sendNtfy(topic, title, message) {
  await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
    method: "POST",
    headers: {
      Title: title,
      Priority: "high",
      Tags: "bell,books",
      Click: "https://lms.umt.edu.pk",
    },
    body: message,
  });
}

/**
 * Sends instant notification via Telegram Bot API
 */
async function sendTelegram(token, chatId, text) {
  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: "Markdown",
    }),
  });
}

function escapeMarkdown(str) {
  return String(str).replace(/([_*`\[])/g, "\\$1");
}
