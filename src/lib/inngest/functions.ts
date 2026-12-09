import { inngest } from "./client";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  evaluateFilter,
  matchesDefinition,
  parseDefinition,
  fetchAllEvaluable,
  fetchSegmentMemberIds,
  replaceSegmentMembers,
  EVALUABLE_SELECT,
  type EvaluableContact,
} from "@/lib/segments";
import { defaultFrom } from "@/lib/email/provider";
import {
  reserveSendSlot,
  minutesUntilCounterReset,
} from "@/lib/email/send-cap";
import {
  sendViaMailbox,
  revalidateMailbox,
  isRetryableSendFailure,
  MAILBOX_SENDER_COLUMNS,
  type MailboxSender,
} from "@/lib/email/send";
import { renderTemplate, withUnsubscribe } from "@/lib/email/template";
import { resolveBookingLink } from "@/lib/email/booking-link";
import { wrapEmail } from "@/lib/email/layout";
import { recordOutboundMessage } from "@/lib/inbox/outbound";
import {
  withOpenPixel,
  withClickTracking,
  replyAddress,
  type TrackContext,
} from "@/lib/email/tracking";
import { unsubUrl, unsubHeaders } from "@/lib/unsubscribe";
import { notifyCampaignFinished } from "@/lib/integrations/notify";
import { enrollContacts } from "@/lib/campaigns/enroll";
import {
  parseGraph,
  parseExitConfig,
  hasExitCriteria,
  getNode,
  findTriggerNode,
  nextNodeId,
  evaluateBranch,
} from "@/lib/workflows";
import {
  lookupCompanyLinkedIn,
  lookupPersonLinkedIn,
} from "@/lib/enrichment/linkedin-lookup";
import { LIFECYCLE_STAGES, type LifecycleStage } from "@/lib/types";
import { nextSendTime, ALWAYS_ON, type SendWindow } from "@/lib/schedule";

/** Records per LinkedIn backfill event — keeps a single run bounded. */
const LINKEDIN_BATCH = 25;
/** Records of each kind the nightly sweep queues per run, across all orgs. */
const LINKEDIN_SWEEP_LIMIT = 200;
/** Don't retry a record that already came up empty until this many days pass. */
const LINKEDIN_RETRY_DAYS = 30;

/** Read an org's configured send window (falls back to always-on). */
async function loadSendWindow(
  admin: ReturnType<typeof createAdminClient>,
  orgId: string
): Promise<SendWindow> {
  const { data } = await admin
    .from("organizations")
    .select("send_timezone, send_window_start, send_window_end, send_days")
    .eq("id", orgId)
    .maybeSingle();
  if (!data) return ALWAYS_ON;
  return {
    timezone: (data.send_timezone as string) ?? "UTC",
    startHour: (data.send_window_start as number) ?? 0,
    endHour: (data.send_window_end as number) ?? 24,
    days: (data.send_days as number[]) ?? ALWAYS_ON.days,
  };
}

/**
 * Smoke-test function proving the durable job engine is wired end-to-end.
 * Trigger by sending the "test/hello" event.
 */
export const helloWorld = inngest.createFunction(
  { id: "hello-world", triggers: [{ event: "test/hello" }] },
  async ({ event, step }) => {
    await step.sleep("wait-a-moment", "1s");
    return { message: `Hello ${event.data?.name ?? "world"}!` };
  }
);

/**
 * Hourly re-evaluation of every dynamic segment across all orgs. Recomputes
 * membership, refreshes the cached segment_members rows, stamps
 * last_evaluated_at, and emits `segment/members.changed` with the added/removed
 * contacts — the auto-enroll hook that campaigns (E5) and workflows (E6) consume.
 */
export const reevaluateSegments = inngest.createFunction(
  { id: "reevaluate-segments", triggers: [{ cron: "0 * * * *" }] },
  async ({ step }) => {
    const admin = createAdminClient();

    const { data: segments } = await admin
      .from("segments")
      .select("id, org_id, definition")
      .eq("type", "dynamic");

    let processed = 0;
    for (const seg of segments ?? []) {
      const change = await step.run(`reevaluate-${seg.id}`, async () => {
        // Page past the PostgREST row cap so membership isn't truncated.
        const contacts = await fetchAllEvaluable(admin, seg.org_id);

        const matched = evaluateFilter(
          contacts,
          parseDefinition(seg.definition)
        );
        const matchedIds = new Set(matched.map((c) => c.id));

        // Paged too: reading only the first 1000 cached rows would report
        // every member past the cap as newly "added" on each run.
        const existingIds = new Set(
          await fetchSegmentMemberIds(admin, seg.org_id, {
            id: seg.id,
            type: "static",
            definition: parseDefinition(seg.definition),
          })
        );

        const added = [...matchedIds].filter((id) => !existingIds.has(id));
        const removed = [...existingIds].filter((id) => !matchedIds.has(id));

        // Replace the cached membership. Chunked, and throwing on failure —
        // the delete has already run, so a swallowed insert error would leave
        // the segment empty while the run reports success.
        await replaceSegmentMembers(
          admin,
          seg.org_id,
          seg.id,
          matched.map((c) => c.id)
        );
        await admin
          .from("segments")
          .update({ last_evaluated_at: new Date().toISOString() })
          .eq("id", seg.id);

        return { added, removed };
      });

      if (change.added.length || change.removed.length) {
        await step.sendEvent(`notify-${seg.id}`, {
          name: "segment/members.changed",
          data: {
            segmentId: seg.id,
            orgId: seg.org_id,
            added: change.added,
            removed: change.removed,
          },
        });
      }
      processed++;
    }

    return { processed };
  }
);

/**
 * Durable campaign send engine. One run per enrollment: walks the sequence,
 * honoring per-step delays, re-checking enrollment + campaign status and
 * suppressions before each send, writing a `sent` event (funnel source), and
 * advancing current_step so a paused/resumed campaign continues where it left off.
 */
type LoadedContact = {
  id: string;
  email: string | null;
  first_name: string | null;
  last_name: string | null;
  phone: string | null;
  title: string | null;
  lifecycle_stage: string | null;
  companies: { name: string | null } | null;
};

export const campaignEngine = inngest.createFunction(
  {
    id: "campaign-enrollment",
    triggers: [{ event: "campaign/enrollment.started" }],
    concurrency: { limit: 20 },
    // One live run per enrollment. Pausing a campaign leaves its run sleeping in
    // a wait/cap step; resuming re-emits `enrollment.started` for every active
    // enrollment. Without this, the resume spawns a *second* run alongside the
    // still-sleeping original and the contact receives every remaining step
    // twice. "skip" drops the duplicate while a run is still in progress; if the
    // original already woke and stopped, no run is active so the re-emit starts a
    // fresh one from current_step. Also guards double resume-clicks.
    singleton: { key: "event.data.enrollmentId", mode: "skip" },
    // If a step exhausts its retries, flip the enrollment to a terminal state so
    // it stops rather than sitting 'active' with current_step frozen forever.
    onFailure: async ({ event }) => {
      const enrollmentId = event.data.event.data?.enrollmentId as
        | string
        | undefined;
      if (!enrollmentId) return;
      const admin = createAdminClient();
      await admin
        .from("campaign_enrollments")
        .update({ status: "failed" })
        .eq("id", enrollmentId)
        .eq("status", "active");
    },
  },
  async ({ event, step }) => {
    const admin = createAdminClient();
    const enrollmentId = event.data.enrollmentId as string;

    const ctx = await step.run("load", async () => {
      const { data: enr } = await admin
        .from("campaign_enrollments")
        .select("*")
        .eq("id", enrollmentId)
        .single();
      if (!enr) return null;
      const { data: steps } = await admin
        .from("campaign_steps")
        .select("*")
        .eq("campaign_id", enr.campaign_id)
        .order("position", { ascending: true });
      const { data: contact } = await admin
        .from("contacts")
        .select(
          "id, email, first_name, last_name, phone, title, lifecycle_stage, companies(name)"
        )
        .eq("id", enr.contact_id)
        .single();
      let mailbox: {
        id: string;
        email: string;
        display_name: string | null;
        daily_limit: number;
        user_id: string | null;
      } | null = null;
      const { data: campaign } = await admin
        .from("campaigns")
        .select("mailbox_id, scheduled_at, send_delay_minutes")
        .eq("id", enr.campaign_id)
        .single();
      if (campaign?.mailbox_id) {
        const { data } = await admin
          .from("mailboxes")
          .select("id, email, display_name, daily_limit, user_id")
          .eq("id", campaign.mailbox_id)
          .single();
        mailbox = data;
      }
      const sendWindow = await loadSendWindow(admin, enr.org_id as string);
      // The mailbox owner's own calendar link, falling back to the org's.
      const bookingUrl = await resolveBookingLink(admin, {
        orgId: enr.org_id as string,
        userId: mailbox?.user_id,
      });
      return {
        orgId: enr.org_id as string,
        campaignId: enr.campaign_id as string,
        scheduledAt: (campaign?.scheduled_at as string | null) ?? null,
        sendDelayMinutes: (campaign?.send_delay_minutes as number | null) ?? 0,
        startIndex: (enr.current_step as number) ?? 0,
        steps: (steps ?? []) as {
          id: string;
          position: number;
          subject: string | null;
          body: string | null;
          wait_minutes: number;
        }[],
        contact: contact as LoadedContact | null,
        mailbox,
        bookingUrl,
        sendWindow,
      };
    });

    if (!ctx || !ctx.contact) return { skipped: true };

    const merge = {
      first_name: ctx.contact.first_name,
      last_name: ctx.contact.last_name,
      email: ctx.contact.email,
      phone: ctx.contact.phone,
      title: ctx.contact.title,
      lifecycle_stage: ctx.contact.lifecycle_stage,
      company: ctx.contact.companies?.name ?? "",
      // Same for every step of this enrollment: sending identity + booking link.
      sender_name: ctx.mailbox?.display_name ?? "",
      sender_email: ctx.mailbox?.email ?? "",
      booking_link: ctx.bookingUrl ?? "",
    };
    const from = ctx.mailbox
      ? `${ctx.mailbox.display_name ?? ""} <${ctx.mailbox.email}>`.trim()
      : defaultFrom();

    // Deferred start: hold the very first send until the scheduled calendar
    // time, or — for the "At delay" send mode — until send_delay_minutes after
    // enrollment. The two are mutually exclusive (the builder sets one or none).
    if (ctx.startIndex === 0) {
      if (ctx.scheduledAt) {
        const when = new Date(ctx.scheduledAt);
        if (when.getTime() > Date.now()) {
          await step.sleepUntil("scheduled-start", when);
        }
      } else if (ctx.sendDelayMinutes > 0) {
        await step.sleep("send-delay", `${ctx.sendDelayMinutes}m`);
      }
    }

    for (let i = ctx.startIndex; i < ctx.steps.length; i++) {
      const s = ctx.steps[i];
      if (s.wait_minutes > 0) {
        await step.sleep(`wait-${i}`, `${s.wait_minutes}m`);
      }

      // Daily send cap per mailbox. Atomically reserve a slot (see
      // reserve_mailbox_send); if the mailbox has hit its limit for the day,
      // sleep until the next UTC day and try again. The reservation is atomic in
      // Postgres, so concurrent enrollment runs can't collectively exceed the
      // cap. Protects sender reputation on large enrollments.
      if (ctx.mailbox && ctx.mailbox.daily_limit > 0) {
        for (let attempt = 0; attempt < 90; attempt++) {
          const reserved = await step.run(`cap-reserve-${i}-${attempt}`, () =>
            reserveSendSlot(admin, {
              orgId: ctx.orgId,
              mailboxId: ctx.mailbox!.id,
              limit: ctx.mailbox!.daily_limit,
            })
          );
          if (reserved) break;
          const waitMinutes = await step.run(`cap-wait-calc-${i}-${attempt}`, async () =>
            minutesUntilCounterReset()
          );
          await step.sleep(`cap-wait-${i}-${attempt}`, `${waitMinutes}m`);
        }
      }

      // Respect the org's send window (timezone + quiet hours / weekdays): if
      // now falls outside it, sleep until the next open slot before sending.
      const windowWaitUntil = await step.run(`window-check-${i}`, async () => {
        const target = nextSendTime(new Date(), ctx.sendWindow);
        return target.getTime() > Date.now() ? target.toISOString() : null;
      });
      if (windowWaitUntil) {
        await step.sleepUntil(`window-wait-${i}`, new Date(windowWaitUntil));
      }

      // Pre-send gate: re-check enrollment/campaign status + suppressions after
      // any delay. Read-only (plus the unsubscribe short-circuit), so retrying
      // it is safe and never sends.
      const gate = await step.run(`gate-${i}`, async () => {
        const { data: enr } = await admin
          .from("campaign_enrollments")
          .select("status")
          .eq("id", enrollmentId)
          .single();
        if (!enr || enr.status !== "active") return { stop: true };

        const { data: campaign } = await admin
          .from("campaigns")
          .select("status")
          .eq("id", ctx.campaignId)
          .single();
        if (!campaign || campaign.status !== "active") return { stop: true };

        const email = ctx.contact!.email;
        if (!email) return { stop: true };

        const { data: supp } = await admin
          .from("suppressions")
          .select("id")
          .eq("org_id", ctx.orgId)
          .eq("email", email)
          .maybeSingle();
        if (supp) {
          await admin
            .from("campaign_enrollments")
            .update({ status: "unsubscribed" })
            .eq("id", enrollmentId);
          return { stop: true };
        }
        return { stop: false };
      });

      if (gate.stop) return { stopped: true, at: i };

      // Isolate the non-idempotent provider send in its own step. Inngest
      // memoizes a step's result once it succeeds, so a failure in the
      // bookkeeping steps below only retries *those* — it can never re-send this
      // email. (A throw inside this step itself still retries the send, but the
      // ordinary transient-DB-error case that drove duplicate sends is gone.)
      const res = await step.run(`send-${i}`, async () => {
        const email = ctx.contact!.email!;
        const track: TrackContext = {
          orgId: ctx.orgId,
          contactId: ctx.contact!.id,
          campaignId: ctx.campaignId,
          stepId: s.id,
        };
        const subject = renderTemplate(s.subject ?? "", merge);
        // Body links get click-tracked first, then the unsubscribe footer is
        // appended (untracked), then the open pixel is added last — finally the
        // whole fragment is wrapped in the shared client-safe email shell.
        const html = wrapEmail(
          withOpenPixel(
            withUnsubscribe(
              withClickTracking(renderTemplate(s.body ?? "", merge), track),
              unsubUrl(ctx.contact!.id, ctx.campaignId)
            ),
            track
          )
        );
        // Load the sender row fresh (not carried in ctx) so encrypted tokens
        // stay out of memoized step state and any refresh persisted by a prior
        // send in this run is picked up. Address-only campaigns pass null and
        // fall back to the global provider.
        let sender: MailboxSender | null = null;
        if (ctx.mailbox) {
          const { data } = await admin
            .from("mailboxes")
            .select(MAILBOX_SENDER_COLUMNS)
            .eq("id", ctx.mailbox.id)
            .single();
          sender = data as MailboxSender | null;
        }
        const sent = await sendViaMailbox(admin, sender, {
          from,
          to: email,
          subject,
          html,
          replyTo: replyAddress(track, enrollmentId),
          headers: unsubHeaders(ctx.contact!.id, ctx.campaignId),
        });
          // A retryable provider failure (rate limit, 5xx, network) must not
          // fall through to `record`/`advance`: that logs a failure and moves on
          // to the next step, so this contact silently never receives the email
          // and no one finds out. Throwing hands the step back to Inngest, which
          // re-runs the send with backoff. Permanent failures (400/403) still
          // record and advance as before.
        if (isRetryableSendFailure(sent))
          throw new Error(`Retryable send failure: ${sent.error ?? "unknown"}`);
        return sent;
      });

      await step.run(`record-${i}`, async () => {
        await admin.from("events").insert({
          org_id: ctx.orgId,
          type: res.status === "sent" ? "sent" : "failed",
          campaign_id: ctx.campaignId,
          campaign_step_id: s.id,
          contact_id: ctx.contact!.id,
          metadata: {
            message_id: res.id,
            error: res.error ?? null,
            mailbox_id: ctx.mailbox?.id ?? null,
          },
        });
        // Also land the send in the contact's Inbox thread, so the campaign
        // email reads as a message bubble next to the replies it draws rather
        // than as a bare "Email sent" line. The body is re-rendered here
        // deliberately: the delivered one carries the open pixel and rewritten
        // click links, and the thread renders outbound HTML live.
        if (res.status === "sent") {
          await recordOutboundMessage(admin, {
            orgId: ctx.orgId,
            contactId: ctx.contact!.id,
            from,
            to: ctx.contact!.email!,
            subject: renderTemplate(s.subject ?? "", merge),
            bodyHtml: renderTemplate(s.body ?? "", merge),
            providerMessageId: res.id,
            campaignId: ctx.campaignId,
          });
        }
      });

      await step.run(`advance-${i}`, async () => {
        await admin
          .from("campaign_enrollments")
          .update({ current_step: i + 1 })
          .eq("id", enrollmentId);
      });
    }

    await step.run("complete", async () => {
      await admin
        .from("campaign_enrollments")
        .update({ status: "completed" })
        .eq("id", enrollmentId);
      await admin.from("events").insert({
        org_id: ctx.orgId,
        type: "completed",
        campaign_id: ctx.campaignId,
        contact_id: ctx.contact!.id,
      });
      await notifyCampaignFinished(
        admin,
        ctx.orgId,
        ctx.contact!.id,
        ctx.campaignId,
      );
    });

    return { completed: true };
  }
);

/**
 * Durable workflow execution engine. One run per enrolled contact: walks the
 * node graph from the trigger, executing each action (send email / wait /
 * set lifecycle / add to segment / branch), recording workflow_run_steps and
 * events, re-checking run + workflow status before each node, and persisting
 * current_node so pause/resume continues where it left off.
 */
export const workflowRun = inngest.createFunction(
  {
    id: "workflow-run",
    triggers: [{ event: "workflow/run.started" }],
    concurrency: { limit: 20 },
    // One live run per workflow_run row — a resumed/re-triggered run must not
    // execute alongside a still-sleeping original (same double-send hazard as
    // the campaign engine).
    singleton: { key: "event.data.runId", mode: "skip" },
    // Terminal-fail a run whose step ran out of retries so it doesn't sit
    // 'active' with current_node frozen forever.
    onFailure: async ({ event }) => {
      const runId = event.data.event.data?.runId as string | undefined;
      if (!runId) return;
      const admin = createAdminClient();
      await admin
        .from("workflow_runs")
        .update({ status: "failed", ended_at: new Date().toISOString() })
        .eq("id", runId)
        .eq("status", "active");
    },
  },
  async ({ event, step }) => {
    const admin = createAdminClient();
    const runId = event.data.runId as string;

    const ctx = await step.run("load", async () => {
      const { data: run } = await admin
        .from("workflow_runs")
        .select("*")
        .eq("id", runId)
        .single();
      if (!run) return null;
      const { data: wf } = await admin
        .from("workflows")
        .select("*")
        .eq("id", run.workflow_id)
        .single();
      const { data: contact } = await admin
        .from("contacts")
        .select(EVALUABLE_SELECT)
        .eq("id", run.contact_id)
        .single();
      const sendWindow = await loadSendWindow(admin, run.org_id as string);
      // A workflow sends through a single mailbox, so its sending identity is
      // fixed for the whole run — resolve it once for the {{sender_*}} tokens.
      let sender: {
        id: string;
        email: string;
        display_name: string | null;
        user_id: string | null;
        daily_limit: number;
      } | null = null;
      if (wf?.mailbox_id) {
        const { data } = await admin
          .from("mailboxes")
          .select("id, email, display_name, user_id, daily_limit")
          .eq("id", wf.mailbox_id)
          .single();
        sender = data;
      }
      // The mailbox owner's own calendar link, falling back to the org's.
      const bookingUrl = await resolveBookingLink(admin, {
        orgId: run.org_id as string,
        userId: sender?.user_id,
      });
      return {
        run,
        wf,
        contact,
        sendWindow,
        bookingUrl,
        sender,
      };
    });

    if (!ctx || !ctx.run || !ctx.wf || !ctx.contact) return { skipped: true };

    const contact = ctx.contact as unknown as EvaluableContact;
    const orgId = ctx.run.org_id as string;
    const workflowId = ctx.run.workflow_id as string;
    const graph = parseGraph(ctx.wf.graph);
    const trigger = findTriggerNode(graph);
    let current: string | null =
      (ctx.run.current_node as string | null) ??
      (trigger ? nextNodeId(graph, trigger.id) : null);

    const merge = {
      first_name: contact.first_name,
      last_name: contact.last_name,
      email: contact.email,
      company: contact.companies?.name ?? "",
      sender_name: ctx.sender?.display_name ?? "",
      sender_email: ctx.sender?.email ?? "",
      booking_link: ctx.bookingUrl ?? "",
    };
    let guard = 0;
    while (current && guard < 100) {
      guard++;
      const node = getNode(graph, current);
      if (!node) break;

      if (node.data.action === "wait") {
        const cfg = node.data.config ?? {};
        if (cfg.mode === "until_time" && typeof cfg.time === "string") {
          // Sleep until the next UTC occurrence of HH:MM.
          const [h, m] = cfg.time.split(":").map(Number);
          if (Number.isFinite(h) && Number.isFinite(m)) {
            const now = new Date();
            const target = new Date(now);
            target.setUTCHours(h, m, 0, 0);
            if (target.getTime() <= now.getTime())
              target.setUTCDate(target.getUTCDate() + 1);
            await step.sleepUntil(`wait-${node.id}`, target);
          }
        } else {
          const minutes = Number(cfg.minutes) || 0;
          if (minutes > 0) await step.sleep(`wait-${node.id}`, `${minutes}m`);
        }
      }

      const outcome = await step.run(`node-${node.id}`, async () => {
        const { data: run } = await admin
          .from("workflow_runs")
          .select("status")
          .eq("id", runId)
          .single();
        if (!run || run.status !== "active") return { stop: true, next: null };
        const { data: wf } = await admin
          .from("workflows")
          .select("status, mailbox_id, exit_config")
          .eq("id", workflowId)
          .single();
        if (!wf || wf.status !== "running") return { stop: true, next: null };

        // Early-exit criteria: reply, goal stage, segment membership, or a
        // field condition — whichever fires first stops the run.
        const exit = parseExitConfig(wf.exit_config);
        if (hasExitCriteria(exit)) {
          let exitReason: string | null = null;

          // Fields-based checks (goal stage / condition rules) run against a
          // fresh read so stage/attribute changes mid-run are respected.
          if (exit.goalStage || (exit.rules && exit.rules.length)) {
            const { data: fresh } = await admin
              .from("contacts")
              .select(EVALUABLE_SELECT)
              .eq("id", contact.id)
              .single();
            const c = fresh as unknown as EvaluableContact | null;
            if (c) {
              if (exit.goalStage && c.lifecycle_stage === exit.goalStage)
                exitReason = "goal";
              if (
                !exitReason &&
                exit.rules &&
                exit.rules.length &&
                matchesDefinition(c, {
                  match: exit.match ?? "all",
                  rules: exit.rules,
                })
              )
                exitReason = "condition";
            }
          }

          if (!exitReason && exit.segmentId) {
            const { data: member } = await admin
              .from("segment_members")
              .select("contact_id")
              .eq("segment_id", exit.segmentId)
              .eq("contact_id", contact.id)
              .maybeSingle();
            if (member) exitReason = "segment";
          }

          if (!exitReason && exit.onReply) {
            const { data: replied } = await admin
              .from("events")
              .select("id")
              .eq("org_id", orgId)
              .eq("workflow_id", workflowId)
              .eq("contact_id", contact.id)
              .eq("type", "replied")
              .limit(1)
              .maybeSingle();
            if (replied) exitReason = "reply";
          }

          if (exitReason) {
            await admin
              .from("workflow_runs")
              .update({ status: "stopped", ended_at: new Date().toISOString() })
              .eq("id", runId);
            await admin.from("events").insert({
              org_id: orgId,
              type: "exited",
              contact_id: contact.id,
              workflow_id: workflowId,
              workflow_node_id: node.id,
              metadata: { reason: exitReason },
            });
            return { stop: true, next: null };
          }
        }

        const { data: rs } = await admin
          .from("workflow_run_steps")
          .insert({
            org_id: orgId,
            run_id: runId,
            node_id: node.id,
            node_type: node.data.action ?? node.data.kind,
            status: "entered",
          })
          .select("id")
          .single();

        let branch: boolean | undefined;
        // When set, this node needs an email sent. The actual provider send is
        // deferred to an isolated step below so a retry of the bookkeeping can
        // never re-send (see the campaign engine for the same pattern).
        let sendPayload:
          | {
              from: string;
              to: string;
              subject: string;
              html: string;
              headers: Record<string, string>;
            }
          | null = null;
        try {
          switch (node.data.action) {
            case "send_email": {
              if (contact.email) {
                // Never email a suppressed (unsubscribed/bounced) address.
                const { data: supp } = await admin
                  .from("suppressions")
                  .select("id")
                  .eq("org_id", orgId)
                  .eq("email", contact.email)
                  .maybeSingle();
                if (supp) {
                  await admin.from("events").insert({
                    org_id: orgId,
                    type: "skipped",
                    contact_id: contact.id,
                    workflow_id: workflowId,
                    workflow_node_id: node.id,
                    metadata: { reason: "suppressed" },
                  });
                  break;
                }
                let from = defaultFrom();
                if (wf.mailbox_id) {
                  const { data: m } = await admin
                    .from("mailboxes")
                    .select("email, display_name")
                    .eq("id", wf.mailbox_id)
                    .single();
                  if (m) from = `${m.display_name ?? ""} <${m.email}>`.trim();
                }
                const cfg = node.data.config ?? {};
                const subject = renderTemplate(String(cfg.subject ?? ""), merge);
                const html = wrapEmail(
                  withUnsubscribe(
                    renderTemplate(String(cfg.body ?? ""), merge),
                    unsubUrl(contact.id, "")
                  )
                );
                sendPayload = {
                  from,
                  to: contact.email,
                  subject,
                  html,
                  headers: unsubHeaders(contact.id, ""),
                };
              }
              break;
            }
            case "set_lifecycle": {
              const stage = String(node.data.config?.stage ?? "");
              if (
                LIFECYCLE_STAGES.includes(stage as LifecycleStage) &&
                contact.lifecycle_stage !== stage
              ) {
                await admin
                  .from("contacts")
                  .update({ lifecycle_stage: stage })
                  .eq("id", contact.id);
                // Let stage-change triggers / goal-exits react to this change.
                await inngest.send({
                  name: "contact/stage.changed",
                  data: {
                    orgId,
                    contactId: contact.id,
                    from: contact.lifecycle_stage,
                    to: stage,
                  },
                });
              }
              break;
            }
            case "add_to_segment": {
              const segmentId = String(node.data.config?.segmentId ?? "");
              if (segmentId) {
                // Only a static segment can hold a hand-added member: the
                // hourly re-evaluation replaces a dynamic segment's membership
                // wholesale, so a write here would silently vanish inside the
                // hour. The builder only offers static segments, but a workflow
                // saved before that (or a segment later switched to dynamic)
                // can still reach this.
                const { data: target } = await admin
                  .from("segments")
                  .select("id, type")
                  .eq("id", segmentId)
                  .eq("org_id", orgId)
                  .maybeSingle();

                if (target && (target as { type: string }).type === "static") {
                  const { data: inserted } = await admin
                    .from("segment_members")
                    .upsert(
                      {
                        org_id: orgId,
                        segment_id: segmentId,
                        contact_id: contact.id,
                      },
                      {
                        onConflict: "segment_id,contact_id",
                        ignoreDuplicates: true,
                      }
                    )
                    .select("contact_id");

                  // Announce it so `segment_entry` workflows and segment
                  // campaigns react to a hand-added member the same way they
                  // react to the cron's. Only when the row is actually new —
                  // ignoreDuplicates returns nothing for an existing member.
                  if (inserted?.length) {
                    await inngest.send({
                      name: "segment/members.changed",
                      data: {
                        segmentId,
                        orgId,
                        added: [contact.id],
                        removed: [],
                      },
                    });
                  }
                }
              }
              break;
            }
            case "enroll_campaign": {
              // Bridge into the campaign engine: enrol this contact into the
              // chosen sequence (same eligibility rules as manual enrolment),
              // then kick the send engine for each new enrollment.
              const campaignId = String(node.data.config?.campaignId ?? "");
              if (campaignId) {
                const enrolledIds = await enrollContacts(admin, {
                  orgId,
                  campaignId,
                  contactIds: [contact.id],
                });
                if (enrolledIds.length) {
                  await inngest.send(
                    enrolledIds.map((eid) => ({
                      name: "campaign/enrollment.started",
                      data: { enrollmentId: eid },
                    }))
                  );
                }
              }
              break;
            }
            case "move_to_workflow": {
              // Transfer: start a run in the target workflow. This node is
              // terminal (no outgoing edge), so the current run ends after it.
              const targetId = String(node.data.config?.workflowId ?? "");
              if (targetId && targetId !== workflowId) {
                const movedRunIds = await enrollContactsInWorkflow(
                  admin,
                  orgId,
                  targetId,
                  [contact.id],
                  // Bound A→B→A move loops: don't re-move a contact into a
                  // workflow they ran in the last hour.
                  { cooldownMinutes: WORKFLOW_REENROLL_COOLDOWN_MIN }
                );
                if (movedRunIds.length) {
                  await inngest.send(
                    movedRunIds.map((rid) => ({
                      name: "workflow/run.started",
                      data: { runId: rid },
                    }))
                  );
                }
              }
              break;
            }
            case "end_flow":
              // Terminal marker: no outgoing edge, so the run completes here.
              break;
            case "webhook": {
              const url = String(node.data.config?.url ?? "");
              if (/^https:\/\/.+/i.test(url)) {
                const res = await fetch(url, {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    workflow_id: workflowId,
                    node_id: node.id,
                    contact: {
                      id: contact.id,
                      email: contact.email,
                      first_name: contact.first_name,
                      last_name: contact.last_name,
                      lifecycle_stage: contact.lifecycle_stage,
                      company: contact.companies?.name ?? null,
                    },
                  }),
                });
                await admin.from("events").insert({
                  org_id: orgId,
                  type: res.ok ? "webhook" : "failed",
                  contact_id: contact.id,
                  workflow_id: workflowId,
                  workflow_node_id: node.id,
                  metadata: { url, status: res.status },
                });
              }
              break;
            }
            case "branch": {
              branch = evaluateBranch(node, contact);
              break;
            }
          }
          // For a pending send, defer marking the step complete until after the
          // isolated send step succeeds.
          if (!sendPayload) {
            await admin
              .from("workflow_run_steps")
              .update({ status: "completed", completed_at: new Date().toISOString() })
              .eq("id", rs?.id);
          }
        } catch (e) {
          await admin
            .from("workflow_run_steps")
            .update({
              status: "failed",
              completed_at: new Date().toISOString(),
            })
            .eq("id", rs?.id);
          void e;
        }

        const next =
          node.data.action === "branch"
            ? nextNodeId(graph, node.id, branch)
            : nextNodeId(graph, node.id);

        // Defer advancing current_node when a send is pending — the send +
        // record steps below own that transition so the node isn't marked done
        // until the email has actually gone out.
        if (sendPayload) {
          return {
            stop: false,
            next,
            send: sendPayload,
            rsId: (rs?.id as string | undefined) ?? null,
          };
        }

        await admin
          .from("workflow_runs")
          .update({ current_node: next })
          .eq("id", runId);
        return { stop: false, next };
      });

      if (outcome.stop) return { stopped: true };

      // Isolated, non-idempotent send. Once it succeeds Inngest memoizes it, so
      // a failure in the record step only retries the record — never the send.
      if ("send" in outcome && outcome.send) {
        // Same daily cap the campaign engine honors. A workflow sends through
        // the same mailbox — and, when that mailbox is a connected Gmail /
        // Outlook account, against the same provider quota — so leaving this
        // path uncapped let a busy workflow spend the day's allowance and push
        // the account into provider rejections. Over cap, sleep to the UTC
        // rollover and retry rather than dropping the email.
        if (ctx.sender && ctx.sender.daily_limit > 0) {
          for (let attempt = 0; attempt < 90; attempt++) {
            const reserved = await step.run(
              `node-cap-reserve-${node.id}-${attempt}`,
              () =>
                reserveSendSlot(admin, {
                  orgId,
                  mailboxId: ctx.sender!.id,
                  limit: ctx.sender!.daily_limit,
                })
            );
            if (reserved) break;
            const waitMinutes = await step.run(
              `node-cap-wait-calc-${node.id}-${attempt}`,
              async () => minutesUntilCounterReset()
            );
            await step.sleep(
              `node-cap-wait-${node.id}-${attempt}`,
              `${waitMinutes}m`
            );
          }
        }

        // Respect the org's send window before dispatching the email.
        const windowWaitUntil = await step.run(
          `node-window-${node.id}`,
          async () => {
            const target = nextSendTime(new Date(), ctx.sendWindow);
            return target.getTime() > Date.now() ? target.toISOString() : null;
          }
        );
        if (windowWaitUntil) {
          await step.sleepUntil(
            `node-window-wait-${node.id}`,
            new Date(windowWaitUntil)
          );
        }

        const res = await step.run(`node-send-${node.id}`, async () => {
          // Load the sender row fresh so encrypted tokens stay out of memoized
          // step state; null (no/address-only mailbox) falls back to the global
          // provider.
          let sender: MailboxSender | null = null;
          const mailboxId = (ctx.wf as { mailbox_id: string | null }).mailbox_id;
          if (mailboxId) {
            const { data } = await admin
              .from("mailboxes")
              .select(MAILBOX_SENDER_COLUMNS)
              .eq("id", mailboxId)
              .single();
            sender = data as MailboxSender | null;
          }
          const sent = await sendViaMailbox(admin, sender, outcome.send);
          // A retryable provider failure (rate limit, 5xx, network) must not
          // fall through to `record`/`advance`: that logs a failure and moves on
          // to the next step, so this contact silently never receives the email
          // and no one finds out. Throwing hands the step back to Inngest, which
          // re-runs the send with backoff. Permanent failures (400/403) still
          // record and advance as before.
          if (isRetryableSendFailure(sent))
            throw new Error(`Retryable send failure: ${sent.error ?? "unknown"}`);
          return sent;
        });
        await step.run(`node-record-${node.id}`, async () => {
          await admin.from("events").insert({
            org_id: orgId,
            type: res.status === "sent" ? "sent" : "failed",
            contact_id: contact.id,
            workflow_id: workflowId,
            workflow_node_id: node.id,
            metadata: { message_id: res.id, error: res.error ?? null },
          });
          // Mirror the send into the contact's Inbox thread. The stored body is
          // the bare rendered one — `outcome.send.html` is the delivered
          // version, wrapped in the email shell with an unsubscribe footer,
          // which does not belong in a CRM thread.
          if (res.status === "sent") {
            await recordOutboundMessage(admin, {
              orgId,
              contactId: contact.id,
              from: outcome.send!.from,
              to: outcome.send!.to,
              subject: outcome.send!.subject,
              bodyHtml: renderTemplate(
                String(node.data.config?.body ?? ""),
                merge
              ),
              providerMessageId: res.id,
              workflowId,
            });
          }
          if (outcome.rsId) {
            await admin
              .from("workflow_run_steps")
              .update({
                status: "completed",
                completed_at: new Date().toISOString(),
              })
              .eq("id", outcome.rsId);
          }
          await admin
            .from("workflow_runs")
            .update({ current_node: outcome.next })
            .eq("id", runId);
        });
      }

      current = outcome.next ?? null;
    }

    await step.run("complete", async () => {
      await admin
        .from("workflow_runs")
        .update({ status: "completed", ended_at: new Date().toISOString() })
        .eq("id", runId);
    });
    return { completed: true };
  }
);

/**
 * Auto-enroll a campaign's audience on segment entry.
 *
 * A live campaign points at a segment; when someone new joins that segment they
 * belong in the sequence. Without this the segment audience was only ever
 * resolved once, at manual enrollment, so an active campaign on a dynamic
 * segment quietly ignored every contact who started matching afterwards.
 *
 * Eligibility is `enrollContacts`' — email present, not unsubscribed or
 * suppressed, not already enrolled, not in the exclusion segment — and
 * `restrictToSegmentId` re-checks membership, so a contact who joined and left
 * between the event and this run isn't enrolled.
 */
export const campaignSegmentEntry = inngest.createFunction(
  {
    id: "campaign-segment-entry",
    triggers: [{ event: "segment/members.changed" }],
  },
  async ({ event, step }) => {
    const admin = createAdminClient();
    const segmentId = event.data.segmentId as string | undefined;
    const orgId = event.data.orgId as string | undefined;
    const added = event.data.added as string[] | undefined;
    if (!segmentId || !orgId || !Array.isArray(added) || !added.length)
      return { skipped: true };

    // Only campaigns actively sending. Draft/paused/ended/archived ones enroll
    // when (and if) they're started by hand.
    const { data: campaigns } = await admin
      .from("campaigns")
      .select("id, exclude_segment_id")
      .eq("org_id", orgId)
      .eq("segment_id", segmentId)
      .eq("status", "active");

    let enrolled = 0;
    for (const c of campaigns ?? []) {
      const campaign = c as { id: string; exclude_segment_id: string | null };
      const enrollmentIds = await step.run(
        `enroll-${campaign.id}`,
        async () =>
          enrollContacts(admin, {
            orgId,
            campaignId: campaign.id,
            contactIds: added,
            excludeSegmentId: campaign.exclude_segment_id,
            restrictToSegmentId: segmentId,
          })
      );
      if (!enrollmentIds.length) continue;

      await step.sendEvent(
        `kick-${campaign.id}`,
        enrollmentIds.map((id) => ({
          name: "campaign/enrollment.started",
          data: { enrollmentId: id },
        }))
      );
      enrolled += enrollmentIds.length;
    }
    return { enrolled };
  }
);

/**
 * Auto-enroll workflows on segment entry. Consumes `segment/members.changed`,
 * which is emitted by the re-evaluation cron *and* by every hand-made
 * membership change (save, refresh, CSV import, `add_to_segment`), so a static
 * segment triggers workflows just like a dynamic one.
 */
export const workflowSegmentEntry = inngest.createFunction(
  { id: "workflow-segment-entry", triggers: [{ event: "segment/members.changed" }] },
  async ({ event, step }) => {
    const admin = createAdminClient();
    const segmentId = event.data.segmentId as string | undefined;
    const orgId = event.data.orgId as string | undefined;
    const added = event.data.added as string[] | undefined;
    if (!segmentId || !orgId || !Array.isArray(added) || !added.length)
      return { skipped: true };

    const { data: workflows } = await admin
      .from("workflows")
      .select("id, trigger_config")
      .eq("org_id", orgId)
      .eq("trigger_type", "segment_entry")
      .eq("status", "running");

    const matching = (workflows ?? []).filter(
      (w) =>
        (w.trigger_config as { segmentId?: string })?.segmentId === segmentId
    );

    let created = 0;
    for (const wf of matching) {
      const { data: active } = await admin
        .from("workflow_runs")
        .select("contact_id")
        .eq("workflow_id", wf.id)
        .eq("status", "active");
      const activeSet = new Set(
        (active ?? []).map((r) => (r as { contact_id: string }).contact_id)
      );
      const eligible = added.filter((id) => !activeSet.has(id));
      if (!eligible.length) continue;

      const { data: runs } = await admin
        .from("workflow_runs")
        .insert(
          eligible.map((cid) => ({
            org_id: orgId,
            workflow_id: wf.id,
            contact_id: cid,
            status: "active",
          }))
        )
        .select("id");

      if (runs?.length) {
        await step.sendEvent(
          `kick-${wf.id}`,
          runs.map((r) => ({
            name: "workflow/run.started",
            data: { runId: (r as { id: string }).id },
          }))
        );
        created += runs.length;
      }
    }
    return { created };
  }
);

/**
 * Enroll a set of contacts into a workflow, skipping any that already have an
 * active run (the DB also enforces this via a partial unique index). Returns the
 * newly-created run ids. Shared by every trigger handler.
 *
 * Options bound re-enrollment beyond the active-run guard:
 * - `cooldownMinutes`: also skip contacts who *started* a run for this workflow
 *   within the window. Bounds tight cross-workflow loops (A→B→A move chains,
 *   set_lifecycle → stage_change ping-pong) that would otherwise re-enroll
 *   instantly because each run completes before the next begins.
 * - `oncePerContact`: skip contacts who have *ever* run this workflow. Used for
 *   engagement triggers, where a chatty open/click pixel (email clients reload
 *   tracked mail for weeks) must not spin up a fresh run on every reload.
 */
async function enrollContactsInWorkflow(
  admin: ReturnType<typeof createAdminClient>,
  orgId: string,
  workflowId: string,
  contactIds: string[],
  opts: { cooldownMinutes?: number; oncePerContact?: boolean } = {}
): Promise<string[]> {
  if (!contactIds.length) return [];

  const blocked = new Set<string>();

  if (opts.oncePerContact) {
    const { data: ever } = await admin
      .from("workflow_runs")
      .select("contact_id")
      .eq("workflow_id", workflowId)
      .in("contact_id", contactIds);
    for (const r of ever ?? [])
      blocked.add((r as { contact_id: string }).contact_id);
  } else {
    const { data: active } = await admin
      .from("workflow_runs")
      .select("contact_id")
      .eq("workflow_id", workflowId)
      .eq("status", "active");
    for (const r of active ?? [])
      blocked.add((r as { contact_id: string }).contact_id);

    if (opts.cooldownMinutes && opts.cooldownMinutes > 0) {
      const since = new Date(
        Date.now() - opts.cooldownMinutes * 60_000
      ).toISOString();
      const { data: recent } = await admin
        .from("workflow_runs")
        .select("contact_id")
        .eq("workflow_id", workflowId)
        .gte("started_at", since);
      for (const r of recent ?? [])
        blocked.add((r as { contact_id: string }).contact_id);
    }
  }

  const eligible = contactIds.filter((id) => !blocked.has(id));
  if (!eligible.length) return [];

  const { data: runs } = await admin
    .from("workflow_runs")
    .insert(
      eligible.map((cid) => ({
        org_id: orgId,
        workflow_id: workflowId,
        contact_id: cid,
        status: "active",
      }))
    )
    .select("id");
  return (runs ?? []).map((r) => (r as { id: string }).id);
}

// Contacts re-enrolled into the same workflow within this window are treated as
// a runaway loop and skipped (see enrollContactsInWorkflow).
const WORKFLOW_REENROLL_COOLDOWN_MIN = 60;

/**
 * Stop every active run for a contact whose workflow matches `predicate`
 * (evaluated against the workflow's parsed exit_config). Used for exit-on-reply
 * and exit-on-goal. Records an `exited` event per stopped run.
 */
async function exitRunsForContact(
  admin: ReturnType<typeof createAdminClient>,
  orgId: string,
  contactId: string,
  reason: string,
  predicate: (exit: ReturnType<typeof parseExitConfig>) => boolean
): Promise<number> {
  const { data: runs } = await admin
    .from("workflow_runs")
    .select("id, workflow_id")
    .eq("org_id", orgId)
    .eq("contact_id", contactId)
    .eq("status", "active");
  if (!runs?.length) return 0;

  const runRows = runs as { id: string; workflow_id: string }[];
  const { data: wfs } = await admin
    .from("workflows")
    .select("id, exit_config")
    .in("id", [...new Set(runRows.map((r) => r.workflow_id))]);
  const exitByWf = new Map(
    (wfs ?? []).map((w) => {
      const row = w as { id: string; exit_config: unknown };
      return [row.id, parseExitConfig(row.exit_config)];
    })
  );

  let stopped = 0;
  for (const row of runRows) {
    const exit = exitByWf.get(row.workflow_id);
    if (!exit || !predicate(exit)) continue;
    await admin
      .from("workflow_runs")
      .update({ status: "stopped", ended_at: new Date().toISOString() })
      .eq("id", row.id);
    await admin.from("events").insert({
      org_id: orgId,
      type: "exited",
      contact_id: contactId,
      workflow_id: row.workflow_id,
      metadata: { reason },
    });
    stopped++;
  }
  return stopped;
}

/**
 * React to a contact reply: exit any active run set to stop-on-reply, and
 * enroll the contact into every active `reply`-triggered workflow.
 */
export const workflowReplyTrigger = inngest.createFunction(
  { id: "workflow-reply-trigger", triggers: [{ event: "contact/replied" }] },
  async ({ event, step }) => {
    const admin = createAdminClient();
    const orgId = event.data.orgId as string | undefined;
    const contactId = event.data.contactId as string | undefined;
    if (!orgId || !contactId) return { skipped: true };

    const exited = await step.run("exit-on-reply", () =>
      exitRunsForContact(admin, orgId, contactId, "reply", (e) => e.onReply === true)
    );

    const runIds = await step.run("enroll-reply-workflows", async () => {
      const { data: workflows } = await admin
        .from("workflows")
        .select("id")
        .eq("org_id", orgId)
        .eq("trigger_type", "reply")
        .eq("status", "running");
      const all: string[] = [];
      for (const wf of workflows ?? []) {
        all.push(
          ...(await enrollContactsInWorkflow(
            admin,
            orgId,
            (wf as { id: string }).id,
            [contactId]
          ))
        );
      }
      return all;
    });

    if (runIds.length) {
      await step.sendEvent(
        "kick-reply",
        runIds.map((id) => ({
          name: "workflow/run.started",
          data: { runId: id },
        }))
      );
    }
    return { exited, enrolled: runIds.length };
  }
);

/**
 * React to a contact lifecycle-stage change: exit any active run whose goal is
 * the new stage, and enroll the contact into `stage_change`-triggered workflows
 * whose target stage matches (or that target any stage change).
 */
export const workflowStageChange = inngest.createFunction(
  { id: "workflow-stage-change", triggers: [{ event: "contact/stage.changed" }] },
  async ({ event, step }) => {
    const admin = createAdminClient();
    const orgId = event.data.orgId as string | undefined;
    const contactId = event.data.contactId as string | undefined;
    const to = event.data.to as string | undefined;
    if (!orgId || !contactId || !to) return { skipped: true };

    const exited = await step.run("exit-on-goal", () =>
      exitRunsForContact(admin, orgId, contactId, "goal", (e) => e.goalStage === to)
    );

    const runIds = await step.run("enroll-stage-workflows", async () => {
      const { data: workflows } = await admin
        .from("workflows")
        .select("id, trigger_config")
        .eq("org_id", orgId)
        .eq("trigger_type", "stage_change")
        .eq("status", "running");
      const matching = (workflows ?? []).filter((w) => {
        const target = (w.trigger_config as { stage?: string })?.stage;
        return !target || target === to;
      });
      const all: string[] = [];
      for (const wf of matching) {
        all.push(
          ...(await enrollContactsInWorkflow(
            admin,
            orgId,
            (wf as { id: string }).id,
            [contactId],
            // Bound set_lifecycle → stage_change → set_lifecycle ping-pong.
            { cooldownMinutes: WORKFLOW_REENROLL_COOLDOWN_MIN }
          ))
        );
      }
      return all;
    });

    if (runIds.length) {
      await step.sendEvent(
        "kick-stage",
        runIds.map((id) => ({
          name: "workflow/run.started",
          data: { runId: id },
        }))
      );
    }
    return { exited, enrolled: runIds.length };
  }
);

/**
 * Activity-logged workflow trigger. Consumes `contact/activity.logged` (emitted
 * by the addActivity action) and enrolls the contact into every active
 * `activity_logged` workflow whose configured activityType matches ("any" or
 * unset matches every type — e.g. an "appointment booked" workflow narrows to
 * the `appointment` activity type).
 */
export const workflowActivityTrigger = inngest.createFunction(
  { id: "workflow-activity-trigger", triggers: [{ event: "contact/activity.logged" }] },
  async ({ event, step }) => {
    const admin = createAdminClient();
    const orgId = event.data.orgId as string | undefined;
    const contactId = event.data.contactId as string | undefined;
    const activityType = event.data.activityType as string | undefined;
    if (!orgId || !contactId || !activityType) return { skipped: true };

    const runIds = await step.run("enroll-activity-workflows", async () => {
      const { data: workflows } = await admin
        .from("workflows")
        .select("id, trigger_config")
        .eq("org_id", orgId)
        .eq("trigger_type", "activity_logged")
        .eq("status", "running");
      const matching = (workflows ?? []).filter((w) => {
        const want = (w.trigger_config as { activityType?: string })?.activityType;
        return !want || want === "any" || want === activityType;
      });
      const all: string[] = [];
      for (const wf of matching) {
        all.push(
          ...(await enrollContactsInWorkflow(
            admin,
            orgId,
            (wf as { id: string }).id,
            [contactId]
          ))
        );
      }
      return all;
    });

    if (runIds.length) {
      await step.sendEvent(
        "kick-activity",
        runIds.map((id) => ({ name: "workflow/run.started", data: { runId: id } }))
      );
    }
    return { enrolled: runIds.length };
  }
);

/**
 * Enroll a contact into every active workflow with the given engagement
 * `triggerType` (email_opened / email_clicked) and kick the new runs. Shared by
 * the open and click consumers below. The active-run guard in
 * `enrollContactsInWorkflow` keeps a chatty pixel/redirect (clients often reload
 * tracked emails) from starting duplicate runs.
 */
async function enrollEngagementWorkflows(
  admin: ReturnType<typeof createAdminClient>,
  orgId: string,
  contactId: string,
  triggerType: "email_opened" | "email_clicked"
): Promise<string[]> {
  const { data: workflows } = await admin
    .from("workflows")
    .select("id")
    .eq("org_id", orgId)
    .eq("trigger_type", triggerType)
    .eq("status", "running");
  const all: string[] = [];
  for (const wf of workflows ?? []) {
    all.push(
      ...(await enrollContactsInWorkflow(
        admin,
        orgId,
        (wf as { id: string }).id,
        [contactId],
        // Open/click pixels fire repeatedly for the same contact for weeks —
        // enroll them once per workflow, not on every reload.
        { oncePerContact: true }
      ))
    );
  }
  return all;
}

/**
 * Email-open workflow trigger. Consumes `contact/email.opened` (emitted by the
 * open-tracking pixel route) and enrolls the contact into active `email_opened`
 * workflows.
 */
export const workflowEmailOpened = inngest.createFunction(
  { id: "workflow-email-opened", triggers: [{ event: "contact/email.opened" }] },
  async ({ event, step }) => {
    const admin = createAdminClient();
    const orgId = event.data.orgId as string | undefined;
    const contactId = event.data.contactId as string | undefined;
    if (!orgId || !contactId) return { skipped: true };

    const runIds = await step.run("enroll-open-workflows", () =>
      enrollEngagementWorkflows(admin, orgId, contactId, "email_opened")
    );
    if (runIds.length) {
      await step.sendEvent(
        "kick-open",
        runIds.map((id) => ({ name: "workflow/run.started", data: { runId: id } }))
      );
    }
    return { enrolled: runIds.length };
  }
);

/**
 * Link-click workflow trigger. Consumes `contact/email.clicked` (emitted by the
 * click-tracking redirect route) and enrolls the contact into active
 * `email_clicked` workflows.
 */
export const workflowEmailClicked = inngest.createFunction(
  { id: "workflow-email-clicked", triggers: [{ event: "contact/email.clicked" }] },
  async ({ event, step }) => {
    const admin = createAdminClient();
    const orgId = event.data.orgId as string | undefined;
    const contactId = event.data.contactId as string | undefined;
    if (!orgId || !contactId) return { skipped: true };

    const runIds = await step.run("enroll-click-workflows", () =>
      enrollEngagementWorkflows(admin, orgId, contactId, "email_clicked")
    );
    if (runIds.length) {
      await step.sendEvent(
        "kick-click",
        runIds.map((id) => ({ name: "workflow/run.started", data: { runId: id } }))
      );
    }
    return { enrolled: runIds.length };
  }
);

/** All functions served by the /api/inngest endpoint. */

/**
 * Daily connected-mailbox health check.
 *
 * Access tokens are otherwise only refreshed in the course of a send, so a
 * mailbox whose access was revoked (the user withdrew consent, changed their
 * password, left the company) keeps showing a green "Connected" badge until a
 * campaign happens to fail on it — by which point contacts have silently been
 * skipped. Forcing a refresh once a day surfaces the Reconnect prompt while
 * nothing is at stake.
 *
 * Note this is also the safety net for Google's unverified-app behavior: while
 * the OAuth app is in "Testing", refresh tokens expire after 7 days, so every
 * connected Gmail mailbox breaks weekly and the only visible symptom would
 * otherwise be a campaign that stopped sending.
 */
export const mailboxHealthCheck = inngest.createFunction(
  { id: "mailbox-health-check", triggers: [{ cron: "0 5 * * *" }] },
  async ({ step }) => {
    const admin = createAdminClient();

    const { data: mailboxes } = await admin
      .from("mailboxes")
      .select(MAILBOX_SENDER_COLUMNS)
      .not("oauth_email", "is", null);

    const rows = (mailboxes ?? []) as MailboxSender[];
    let healthy = 0;
    let broken = 0;

    for (const m of rows) {
      // One step per mailbox: a provider timeout on one retries only that one,
      // and already-checked mailboxes aren't re-refreshed on the retry.
      const ok = await step.run(`check-${m.id}`, async () =>
        revalidateMailbox(admin, m),
      );
      if (ok) healthy++;
      else broken++;
    }

    return { checked: rows.length, healthy, broken };
  },
);

// ---- LinkedIn backfill ------------------------------------------------------

/**
 * Second-pass LinkedIn discovery for records Find leads couldn't resolve.
 *
 * Search-time enrichment only reads a company's homepage, and people providers
 * only hand back a profile when their own data has one — so records routinely
 * land with linkedin_url null. This job crawls the prospect's site properly
 * (about/contact/team pages) and, if a search backend is configured, searches
 * the web. See lib/enrichment/linkedin-lookup.
 *
 * It runs outside the request: importing 60 companies would otherwise mean
 * hundreds of page fetches while the user waits on a "Add to Companies" click.
 *
 * Every attempt stamps linkedin_lookup_at whether or not it found anything,
 * which is what stops the nightly sweep re-crawling the same dead ends forever.
 */
export const linkedinBackfill = inngest.createFunction(
  {
    id: "linkedin-backfill",
    triggers: [{ event: "enrichment/linkedin.backfill" }],
    // One record at a time per org, and a ceiling on how fast we hit the open
    // web: this job fetches third-party sites, so politeness matters more than
    // throughput. Nothing downstream is waiting on it.
    concurrency: [{ limit: 4, scope: "account" }],
    throttle: { limit: 120, period: "1m" },
    retries: 1,
  },
  async ({ event, step }) => {
    const admin = createAdminClient();
    const { orgId, kind, ids } = event.data as {
      orgId: string;
      kind: "companies" | "contacts";
      ids: string[];
    };
    if (!orgId || !ids?.length) return { skipped: true };

    // Cap per event so one huge import can't produce an unbounded run; the
    // nightly sweep picks up whatever spills over.
    const batch = ids.slice(0, LINKEDIN_BATCH);
    let found = 0;
    let missed = 0;

    for (const id of batch) {
      // One step per record: a flaky site retries just that record, and records
      // already resolved on an earlier attempt aren't re-crawled.
      const result = await step.run(`lookup-${id}`, async () => {
        if (kind === "companies") {
          const { data } = await admin
            .from("companies")
            .select("id, name, website, city, linkedin_url")
            .eq("id", id)
            .eq("org_id", orgId)
            .maybeSingle();
          const co = data as {
            name: string;
            website: string | null;
            city: string | null;
            linkedin_url: string | null;
          } | null;
          // Re-check under the job: the user may have filled it in by hand, or
          // an earlier attempt may have won the race.
          if (!co || co.linkedin_url) return { url: null, skipped: true };

          const hit = await lookupCompanyLinkedIn({
            name: co.name,
            website: co.website,
            city: co.city,
          });
          await admin
            .from("companies")
            .update({
              ...(hit.url ? { linkedin_url: hit.url } : {}),
              linkedin_lookup_at: new Date().toISOString(),
            })
            .eq("id", id)
            .eq("org_id", orgId)
            .is("linkedin_url", null);
          return { url: hit.url, source: hit.source, fetched: hit.fetched };
        }

        const { data } = await admin
          .from("contacts")
          .select(
            "id, first_name, last_name, linkedin_url, companies(name, website)"
          )
          .eq("id", id)
          .eq("org_id", orgId)
          .maybeSingle();
        const c = data as {
          first_name: string | null;
          last_name: string | null;
          linkedin_url: string | null;
          companies: { name: string | null; website: string | null } | null;
        } | null;
        if (!c || c.linkedin_url) return { url: null, skipped: true };

        const hit = await lookupPersonLinkedIn({
          firstName: c.first_name,
          lastName: c.last_name,
          companyName: c.companies?.name ?? null,
          companyWebsite: c.companies?.website ?? null,
        });
        await admin
          .from("contacts")
          .update({
            ...(hit.url ? { linkedin_url: hit.url } : {}),
            linkedin_lookup_at: new Date().toISOString(),
          })
          .eq("id", id)
          .eq("org_id", orgId)
          .is("linkedin_url", null);
        return { url: hit.url, source: hit.source, fetched: hit.fetched };
      });

      if (result?.url) found++;
      else missed++;
    }

    return { kind, checked: batch.length, found, missed };
  },
);

/**
 * Nightly sweep for anything the event-driven backfill never covered: records
 * that predate this feature, arrived by CSV import or CRM sync, or whose first
 * attempt failed. Oldest attempt first, nulls first.
 */
export const linkedinBackfillSweep = inngest.createFunction(
  { id: "linkedin-backfill-sweep", triggers: [{ cron: "0 3 * * *" }] },
  async ({ step }) => {
    const admin = createAdminClient();
    const cutoff = new Date(
      Date.now() - LINKEDIN_RETRY_DAYS * 24 * 60 * 60 * 1000,
    ).toISOString();

    const queued = await step.run("queue-pending", async () => {
      const events: { name: string; data: Record<string, unknown> }[] = [];

      for (const kind of ["companies", "contacts"] as const) {
        const { data } = await admin
          .from(kind)
          .select("id, org_id")
          .is("linkedin_url", null)
          .or(`linkedin_lookup_at.is.null,linkedin_lookup_at.lt.${cutoff}`)
          .order("linkedin_lookup_at", { ascending: true, nullsFirst: true })
          .limit(LINKEDIN_SWEEP_LIMIT);

        // Group by org so each event stays within one workspace.
        const byOrg = new Map<string, string[]>();
        for (const row of (data ?? []) as { id: string; org_id: string }[]) {
          const list = byOrg.get(row.org_id) ?? [];
          list.push(row.id);
          byOrg.set(row.org_id, list);
        }
        for (const [orgId, ids] of byOrg) {
          for (let i = 0; i < ids.length; i += LINKEDIN_BATCH) {
            events.push({
              name: "enrichment/linkedin.backfill",
              data: { orgId, kind, ids: ids.slice(i, i + LINKEDIN_BATCH) },
            });
          }
        }
      }

      if (events.length) await inngest.send(events);
      return events.length;
    });

    return { batches: queued };
  },
);

export const functions = [
  helloWorld,
  reevaluateSegments,
  mailboxHealthCheck,
  campaignEngine,
  campaignSegmentEntry,
  workflowRun,
  workflowSegmentEntry,
  workflowReplyTrigger,
  workflowStageChange,
  workflowActivityTrigger,
  workflowEmailOpened,
  workflowEmailClicked,
  linkedinBackfill,
  linkedinBackfillSweep,
];
