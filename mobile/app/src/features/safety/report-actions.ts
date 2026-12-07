import type { ReportTargetRef, WriteTicket } from '@engine/api';
import * as Clipboard from 'expo-clipboard';
import { Linking } from 'react-native';
import { create } from 'zustand';

import { queryKeys } from '~/data/keys';
import type { WriteSpec } from '~/data/writes';
import { appendLog, errorMessage } from '~/engine/logs';
import { queryClient } from '~/state/query-client';
import { toast } from '~/ui/toast';

import { copy, SUPPORT_EMAIL, type ReportNoun } from './copy';

/** The query holding the viewer's own report on `target`. */
export function ownReportKey(target: ReportTargetRef) {
  return target.kind === 'profile' ? queryKeys.profile.ownReport(target.id) : queryKeys.post.ownReport(target.id);
}

export interface ReportVars {
  target: ReportTargetRef;
  reason: number;
  note?: string;
  noun: ReportNoun;
  /** A private post or reply: the engine seals the moderators' box with the report. */
  encrypted?: boolean;
}

/** The write's own words for the refusals the sheet acts on, and the unseated moderation team. */
function reportFailureText(ticket: WriteTicket, { noun }: ReportVars): string | null {
  switch (ticket.error?.code) {
    case 'DUPLICATE':
      return copy.report.duplicate;
    case 'TARGET_GONE':
      return copy.report.gone(noun);
    case 'MODERATION_NOT_SEATED':
      return copy.report.notSeated;
    default:
      return null;
  }
}

/** Targets whose report sheet is on screen: it says how the report went itself. */
const openSheets = new Map<string, number>();

/** Whether a report sheet for `targetId` is on screen. */
export function reportSheetOpen(targetId: string): boolean {
  return openSheets.has(targetId);
}

/** The report sheet for `targetId` is on screen until the returned cleanup runs. */
export function watchReportSheet(targetId: string): () => void {
  openSheets.set(targetId, (openSheets.get(targetId) ?? 0) + 1);
  return () => {
    const left = (openSheets.get(targetId) ?? 1) - 1;
    if (left > 0) openSheets.set(targetId, left);
    else openSheets.delete(targetId);
  };
}

/**
 * The latest report and withdrawal tickets per target, so a sheet reopened
 * while either is on its way (or not confirmed yet) follows it instead of
 * offering the form, or Withdraw, again.
 */
const useReportTickets = create<{
  byTarget: Readonly<Record<string, string>>;
  withdrawals: Readonly<Record<string, string>>;
}>()(() => ({ byTarget: {}, withdrawals: {} }));

export function rememberReportTicket(targetId: string, ticketId: string): void {
  useReportTickets.setState(({ byTarget }) => ({ byTarget: { ...byTarget, [targetId]: ticketId } }));
}

/** The id of the report ticket last submitted for `targetId`, from any sheet. */
export function useReportTicketId(targetId: string): string | null {
  return useReportTickets((s) => s.byTarget[targetId] ?? null);
}

export function rememberWithdrawTicket(targetId: string, ticketId: string): void {
  useReportTickets.setState(({ withdrawals }) => ({ withdrawals: { ...withdrawals, [targetId]: ticketId } }));
}

/** The id of the withdrawal ticket last submitted for `targetId`, from any sheet. */
export function useWithdrawTicketId(targetId: string): string | null {
  return useReportTickets((s) => s.withdrawals[targetId] ?? null);
}

/**
 * Whether a withdrawal may yet land: on its way, or `unconfirmed` with no
 * check proving it absent. Sending another then could only be refused, and
 * charged (a delete of a report already gone).
 */
export function withdrawalUnsettled(ticket: WriteTicket | null): boolean {
  return ticket?.state === 'pending' || (ticket?.state === 'unconfirmed' && !ticket.retryable);
}

/** Report tickets a toast already announced as sent: each is announced once. */
const announced = new Set<string>();

/**
 * "Report sent" for a report whose sheet closed before it could say so
 * (closed before the engine took it, or while it was on its way). Once per
 * ticket.
 */
export function announceReportSent(ticketId: string): void {
  if (announced.has(ticketId)) return;
  announced.add(ticketId);
  toast.success(copy.toast.reportSent);
}

/**
 * Report a post, reply or profile (`safety.report`, PRD SAFE-04). Once the engine
 * has it, the report counts as sent ("Report sent"), and the network's
 * answer is reconciled silently: the tracker speaks only for a report proven
 * not to have landed, or refused. Not optimistic: nothing shows a report
 * until it exists. One per target: a report sent while one is on its way is
 * dropped, not queued behind it (a second paid write the engine would refuse
 * as `DUPLICATE`).
 */
export const reportWrite: WriteSpec<ReportVars> = {
  key: ({ target }) => `report:${target.id}`,
  submit: (api, { target, reason, note, encrypted }) => api.safety.report(target, reason, note, { encrypted: encrypted === true }),
  intent: () => 'report',
  matches: (ticket, { target }) =>
    ticket.op === 'report' && (ticket.target as { id?: string } | null)?.id === target.id,
  onConfirmed: (ticket, { target, noun }) => {
    queryClient.invalidateQueries({ queryKey: ownReportKey(target) }).catch(() => undefined);
    // Filed without the moderators' box (web's toasts): they may not be able to read it.
    if (ticket.notice === 'unsealed-no-moderators') toast(copy.toast.reportUnsealedNoModerators(noun));
    else if (ticket.notice === 'unsealed-no-key') toast(copy.toast.reportUnsealedNoKey(noun));
  },
  failureText: reportFailureText,
  failureMessage: copy.toast.reportFailed,
};

export interface WithdrawReportVars {
  target: ReportTargetRef;
  /** `OwnReportDTO.id`. */
  reportId: string;
}

/** The neutral words for a withdrawal with nothing left to withdraw: gone, or (v14) resolved meanwhile. */
function withdrawFailureText(ticket: WriteTicket): string | null {
  switch (ticket.error?.code) {
    case 'REPORT_GONE':
      return copy.toast.reportGone;
    case 'REPORT_RESOLVED':
      return copy.toast.reportResolved;
    default:
      return null;
  }
}

/**
 * Withdraw the viewer's report (`safety.withdrawReport`, PRD SAFE-04): the
 * report is deleted. Optimistic, like the toggles: the sheet closes with
 * "Report withdrawn" as soon as the engine has it, the cached report goes,
 * and the network's answer is reconciled silently. A withdrawal proven not
 * to have landed brings the report back ("Couldn't withdraw your report").
 * It shares the report's key: one write per target at a time. A report
 * already gone (`REPORT_GONE`) says so in a neutral toast; the viewer's
 * report is read again. So does one the moderators resolved meanwhile (v14,
 * `REPORT_RESOLVED`): the network keeps it, and the fresh read offers no
 * Withdraw.
 */
export const withdrawReportWrite: WriteSpec<WithdrawReportVars> = {
  key: ({ target }) => `report:${target.id}`,
  submit: (api, { target, reportId }) => api.safety.withdrawReport(target, reportId),
  // Its change is the query cache's alone, which the chain read repairs (`WriteSpec.reconcile`).
  reconcile: null,
  optimistic: ({ target }) => {
    const key = ownReportKey(target);
    const before = queryClient.getQueryData(key);
    queryClient.setQueryData(key, null);
    return () => {
      if (before !== undefined) queryClient.setQueryData(key, before);
    };
  },
  intent: () => 'withdraw',
  matches: (ticket, { target }) =>
    ticket.op === 'report.withdraw' && (ticket.target as { id?: string } | null)?.id === target.id,
  onConfirmed: (_ticket, { target }) => {
    queryClient.setQueryData(ownReportKey(target), null);
  },
  // Already gone: no report to show (the undo put it back), even with no sheet on screen to read it again.
  // Resolved meanwhile: the undo put back a copy that still offers Withdraw, so read it again.
  onFailed: (ticket, { target }) => {
    const code = ticket.error?.code;
    if (code !== 'REPORT_GONE' && code !== 'REPORT_RESOLVED') return;
    const key = ownReportKey(target);
    if (code === 'REPORT_GONE') queryClient.setQueryData(key, null);
    queryClient.invalidateQueries({ queryKey: key }).catch(() => undefined);
  },
  failureText: withdrawFailureText,
  failureNeutral: (ticket) => withdrawFailureText(ticket) !== null,
  failureMessage: copy.toast.withdrawFailed,
};

/** What the reader chose in the sheet: the reason's label and any details. */
export interface MailReport {
  reason: string;
  note?: string;
}

/**
 * The mail draft to the general support contact (PRD SAFE-05, PD-13): subject "Report:
 * post {id}" (or reply, or profile), the link, the "Reason:" line and the details, prefilled from
 * the sheet. The link lives only here, never on the sheet.
 */
export function reportMailUrl(noun: ReportNoun, id: string, url: string, { reason, note }: MailReport): string {
  const subject = encodeURIComponent(copy.report.emailSubject(noun, id));
  const details = note?.trim();
  const body = encodeURIComponent(`${url}\n\nReason: ${reason}${details ? `\n\n${details}` : ''}`);
  return `mailto:${SUPPORT_EMAIL}?subject=${subject}&body=${body}`;
}

/**
 * Opens the mail composer with the report. With no mail app to take it, the
 * address and the link are copied instead, and a toast says so.
 */
export async function emailReport(noun: ReportNoun, id: string, url: string, report: MailReport): Promise<'opened' | 'copied'> {
  try {
    await Linking.openURL(reportMailUrl(noun, id, url, report));
    return 'opened';
  } catch (error) {
    appendLog('info', 'host', `No mail app for the report: ${errorMessage(error)}`);
    await Clipboard.setStringAsync(`${SUPPORT_EMAIL}\n${url}`).catch(() => undefined);
    toast(copy.toast.reportCopied);
    return 'copied';
  }
}
