# Queue SMS Consent Synchronization

The delivery app authenticates with the existing `Authorization: Bearer <MLD_QUEUE_TOKEN>` header.
POST `/api/erp/jobs/delivery/contact-opt-in-attributes` accepts:

```json
{
  "contactId": "123",
  "smsOptIn": true,
  "source": "twilio_start",
  "reason": "verified inbound START",
  "smsConsent": {
    "eventId": "immutable-delivery-event-id",
    "actionId": "stable-delivery-action-id:enqueue-generation",
    "phone": "+13035551234",
    "occurredAt": "2026-11-30T10:00:00.000Z"
  }
}
```

`source: twilio_start` is the authenticated delivery app's assertion that it verified
Twilio's signature and START event. Queue does not independently call Twilio.
Other event sources are `twilio_stop`, `twilio_21610`, and `send_gate_repair`; all
require `smsOptIn: false`. Optional `smsConsent.optIn` must match `smsOptIn`.
Email and phone-call opt-in remain false-only. Legacy false-only requests without
`smsConsent` remain accepted. Contact writebacks execute normally without a dry-run
setting. `ACUMATICA_CONTACT_OPT_IN_DRY_RUN` is obsolete and can be deleted.
Old `dryRun: false` payloads remain compatible; `dryRun: true` jobs/requests are
rejected before queuing or ERP access, never converted into live writes.

## Coordination

Unapplied migration:
`prisma/migrations/20261130120000_add_contact_sms_consent_states/migration.sql`.
Apply it through the normal migration process before deploying this code. No new
environment switches are introduced. Database connections must be session-affine
(direct PostgreSQL or session pooling, not transaction-mode pooling).

`contact_sms_consent_states` is independent of job history. Do not include it in
job-history cleanup. It stores the latest contact revision and per-phone event
state. No historical scan or backfill is needed.

Enqueue takes the PostgreSQL advisory transaction lock for
`delivery-contact-consent:<contactId>`, atomically commits desired state and the
job, then publishes. Occurrence time orders events independently per phone; STOP
wins a START/STOP tie on that phone. Contact consent is false if any managed phone
currently has an opt-out and remains assigned to the ERP contact. This assignment
filter uses the job's existing fresh ERP read; historical removed phones retain
ordering state but cannot block START. An older event on A is not rejected merely because B has
a newer event, and START on B cannot clear A's opt-out. Only a newer START on A
can clear A's block. The latest accepted job enforces this aggregate value, even
when its event requests START on a different phone.
Different same-value events at the same timestamp are conservatively superseded.
An immutable event's new correction action retains its consent revision while
replacing the current action guard. Action enqueue retries return the same job;
queued jobs are republished to recover a prior publish failure. Terminal jobs are
not republished: use a new action ID after a known terminal failure.

Worker loads the persisted job, acquires the same per-contact lock on a dedicated
PostgreSQL session, rechecks revision/event/action, and holds the lock through the
entire ERP read/write/readback. There is no transaction TTL during ERP work.
Connection establishment and advisory lock waits are bounded at 10 seconds;
worker SQL statements are bounded at 15 seconds. ERP phone matching uses the
contact's normalized Phone1/Phone2/Phone3 values, before writing and on readback.

An older versioned SMS job or an unversioned SMS job with managed state returns
`superseded` without ERP calls when SMS is its only target. For mixed-field jobs,
only the stale SMS fields are stripped; email/phone-call opt-outs still run under
the same lock. Their normal business status and verification are returned with
`smsSuperseded: true`, `supersededSmsRevision`, and `currentRevision`. Email-only
and phone-call-only legacy jobs are unaffected. START cannot
be overwritten by an older STOP on the same phone after START's desired state is
committed to queue. A different phone's current STOP still makes the aggregate false.
Queue cannot observe an event still only present in delivery's database: a STOP
that runs before queue receives START may write temporarily, followed by START.

## Recovery

POST returns `jobId`, `reused`, `smsRevision`, transport `status`, and any existing
`result`. Poll the existing authenticated `GET /api/erp/jobs/<jobId>` endpoint.
Transport `succeeded` is not business success: inspect `result.status`.

- `written`, `already_false`, `already_current`: `verification.verified: true` and
  `verification.after["Contact.AttributeCONTEXT"]` contains `{ exposed: true, value: boolean }`.
- `superseded`: no ERP write/read; revision mismatch is reported, not ERP success.
- `refused` with reason `sms_contact_has_opted_out_phone`: a START is blocked by
  another managed phone's opt-out. The job enforces aggregate false and reports
  `requestedSmsOptIn: true`, `effectiveSmsOptIn: false`, `blockingPhones`, and
  `effectiveStatus` (`written` or `already_false`). Its verified readback confirms
  false, not a successful opt-in. Failed aggregate enforcement retains `failed`.
- `failed`, `refused`, `dry_run`: not a verified business write. Readback failure
  includes `verification.verified: false`. Transport-level errors remain in job `error`.

Delivery owns bounded business retries and pending-job recovery. Do not run generic
ERP scans or replay terminal jobs to repair consent.

## Local Verification

`npm.cmd --prefix worker run validate:sms-consent-sync` exercises mocked route,
enqueue, dedicated state, revision checks, phone checks, verification, and lock
serialization. `npm.cmd --prefix worker run validate:delivery-contact-opt-in-writeback`
retains the existing false-only caller coverage. Neither makes live calls.
