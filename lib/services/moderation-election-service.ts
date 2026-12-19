import { logger } from '@/lib/logger';
import type { EvoSDK } from '@dashevo/evo-sdk';
import { Document, PlatformVersion, type DataContract } from '@dashevo/wasm-sdk';
import { CHARTERS_CONTRACT_ID } from '@/lib/moderation-charters/rules.mjs';
import { YAPPR_CONTRACT_ID } from '@/lib/constants';
import type { ElectedModerationDeclaration } from '@/lib/contract-topology';
import { electedDeclarationOf } from '@/lib/moderated-contracts';
import { getEvoSdk } from './evo-sdk-service';
import { networkPlatformVersion } from '@/lib/platform-version.mjs';
import { documentToPlainObject, identifierToBase58 } from './sdk-helpers';

/**
 * The election of the social contract's moderation team (v9 declares elected
 * moderation; docs/archive/SOCIAL_V9.md). Read-only: filing charters, joining and
 * voting are the election script's and the masternodes' business.
 *
 * Everything lives in the moderation charters system contract
 * (`EG7RGfV8…`, `sdk.moderationCharters`):
 *
 * - `submittedCharter` — a leader's proposal for a target contract: the
 *   `reason` documents its team's actions may cite, its reward split;
 * - `electedCharter` — a proposal put to the vote; its create opens or joins
 *   the contest on the contested unique index `byTargetContract` (keyed by the
 *   target contract id), whose winner is the ONLY `electedCharter` ever
 *   stored for the target: the seated charter;
 * - `reason` — the grounds a seated team must cite (41203 otherwise).
 *
 * The contest itself is a masternode vote poll read with
 * `sdk.voting.contestedResourceVoteState`, whose `indexValues` must be the
 * target id as a base58 STRING (an Identifier object is refused by the node).
 */

/** The moderation charters system contract (SystemDataContract::ModerationCharters). */
export const MODERATION_CHARTERS_CONTRACT_ID = CHARTERS_CONTRACT_ID;
const ELECTED_CHARTER = 'electedCharter';
/** How many pages of vote polls to walk looking for the contest's end. */
const MAX_END_DATE_PAGES = 10;
/** Vote polls per end-date page: the node's limit counts polls, not timestamps. */
const END_DATE_PAGE_POLLS = 100;
/** Contenders per vote-state page, and at most this many pages: the 1,000 contenders Platform allows. */
const CONTENDER_PAGE = 100;
const MAX_CONTENDER_PAGES = 10;
/** Clock skew allowed past the latest end a live contest can have. */
const END_DATE_SLACK_MS = 10 * 60 * 1000;
const CONTEST_INDEX = 'byTargetContract';

/** A `reason` a seated team may cite: the proposal lists them by document id. */
export interface CharterReason {
  id: string;
  code: string;
  label: string;
  description?: string;
}

/** A proposal (`submittedCharter`) for the contract. */
export interface CharterProposal {
  id: string;
  leaderId: string;
  /** The contract the team would moderate; null when the document did not say. */
  targetContractId: string | null;
  description: string;
  reasonIds: string[];
  /** Percent of each declared moderators fee the team charges; null = the full amount. */
  moderatorsShare: number | null;
  rewardSplit: { leader: number; equal: number; actions: number } | null;
  createdAt: number | null;
}

/** One contender in the contest for the seat: an `electedCharter` and its tally. */
export interface ElectionContender {
  /** The contender's identity: the charter's leader. */
  identityId: string;
  votes: number | null;
  /** The proposal its application runs on, when the application could be read. */
  submittedCharterId?: string;
  /** The members its application names, when the application could be read. */
  members?: string[];
}

/** The contest for the contract's moderation seat, as the vote poll reports it now. */
export interface ElectionContest {
  contenders: ElectionContender[];
  abstainVotes: number | null;
  lockVotes: number | null;
  /** Set once the poll is decided: the winning leader, or a non-identity outcome ("locked", "noWinner"). */
  winner: { kind: string; identityId: string | null; decidedAtMs: number | null } | null;
  /** When voting ends, when the poll is scheduled (end-date index); null when not found. */
  endsAtMs: number | null;
}

/** The team seated on the contract. */
export interface SeatedTeam {
  electedCharterId: string;
  submittedCharterId: string;
  leaderId: string;
  /** The team besides the leader as it is now: elected and added members, less removed ones. */
  members: string[];
  /** The members the election seated, removed since or not (each holds a seat). */
  electedMembers?: string[];
}

/** A part of the election status that could not be read. */
export type ElectionReadFailure = 'proposals' | 'contest' | 'contestEnd' | 'seatedTeam' | 'seatedReasons';

export interface ElectionStatus {
  declaration: ElectedModerationDeclaration;
  targetContractId: string;
  proposals: CharterProposal[];
  contest: ElectionContest | null;
  seated: SeatedTeam | null;
  /** The reasons the seated team may cite (empty while no team is seated). */
  seatedReasons: CharterReason[];
  /**
   * The reads that FAILED. The fields above hold whatever was read; an empty
   * one next to its failure here means "unknown", never "none" — a timed-out
   * team read must not render as "no team has applied yet".
   */
  failures: ElectionReadFailure[];
  /** Proved chain times used to explain a registration delay without a ticking clock. */
  electionOpensAtMs: number | null;
  chainTimeMs: number | null;
}

/** A data contract as the SDK hands it back. */
type RegisteredContract = NonNullable<Awaited<ReturnType<EvoSDK['contracts']['fetch']>>>;

/** What a registered contract itself says about its election: when it was created, and what it declares. */
export interface ElectionFacts {
  /** The creation block's time; null when the contract does not carry it. */
  createdAtMs: number | null;
  /** Null when its moderators are not elected. */
  declaration: ElectedModerationDeclaration | null;
}

/** The election facts of a contract as registered (fetched, or parsed from the build's snapshot). Does not free it. */
export function electionFactsOf(contract: RegisteredContract): ElectionFacts {
  type Timed = { createdAt?: unknown; $createdAt?: unknown };
  const withTime = contract as unknown as Timed & { toJSON?: () => Timed | undefined };
  // rc.4 has no getter for it; the contract's JSON carries `createdAt` (the creation block's time).
  const json = withTime.toJSON?.();
  const rawCreated = withTime.createdAt ?? withTime.$createdAt ?? json?.createdAt ?? json?.$createdAt;
  const created = rawCreated === undefined ? NaN : Number(rawCreated);
  const moderators = contract.config.moderation?.moderators;
  // Protocol defaults apply when omitted from the registered declaration.
  const declaration = moderators?.$type !== 'elected' ? null
    : electedDeclarationOf({ moderators: { ...moderators, joinWindow: moderators.joinWindow ?? 604_800, voteWindow: moderators.voteWindow ?? 604_800 } });
  return { createdAtMs: Number.isFinite(created) ? created : null, declaration };
}

// ---- pure mappers (unit-tested) ------------------------------------------------

const asNumber = (value: unknown): number | null => {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
};

const idList = (value: unknown): string[] =>
  Array.isArray(value) ? value.map((id) => identifierToBase58(id)).filter((id): id is string => !!id) : [];

/** A `submittedCharter` document (plain object) as the app models it. */
export function toProposal(doc: Record<string, unknown>): CharterProposal {
  const split = doc.rewardSplit as Record<string, unknown> | undefined;
  const leader = asNumber(split?.leader);
  const equal = asNumber(split?.equal);
  const actions = asNumber(split?.actions);
  return {
    id: identifierToBase58(doc.$id ?? doc.id) ?? '',
    leaderId: identifierToBase58(doc.$ownerId ?? doc.ownerId) ?? '',
    targetContractId: identifierToBase58(doc.targetContractId),
    description: typeof doc.description === 'string' ? doc.description : '',
    reasonIds: idList(doc.reasons),
    moderatorsShare: asNumber(doc.moderatorsShare),
    rewardSplit: leader !== null && equal !== null && actions !== null ? { leader, equal, actions } : null,
    createdAt: asNumber(doc.$createdAt ?? doc.createdAt),
  };
}

/** A `reason` document (plain object) as the app models it. */
export function toReason(doc: Record<string, unknown>): CharterReason {
  return {
    id: identifierToBase58(doc.$id ?? doc.id) ?? '',
    code: typeof doc.code === 'string' ? doc.code : '',
    label: typeof doc.label === 'string' ? doc.label : '',
    ...(typeof doc.description === 'string' ? { description: doc.description } : {}),
  };
}

/** The vote poll that holds a contract's seat contest. */
export function contestVotePoll(targetContractId: string) {
  return {
    dataContractId: MODERATION_CHARTERS_CONTRACT_ID,
    documentTypeName: ELECTED_CHARTER,
    indexName: CONTEST_INDEX,
    // A base58 STRING: an Identifier object is refused by the node.
    indexValues: [targetContractId],
  };
}

/**
 * When the contest for `targetContractId` ends, from a `votePollsByEndDate`
 * page: the end time of the entry whose poll is this contract's seat, or null.
 */
export function contestEndFromPolls(
  entries: ReadonlyArray<{ timestampMs: bigint | number; votePolls: ReadonlyArray<unknown> }>,
  targetContractId: string
): number | null {
  for (const entry of entries) {
    for (const poll of entry.votePolls) {
      const p = poll as { contractId?: unknown; documentTypeName?: string; indexName?: string; indexValues?: unknown[] };
      // Every identifier normalised the same way, whatever shape the poll carries it in.
      const contract = identifierToBase58(p.contractId);
      const indexed = identifierToBase58(p.indexValues?.[0]);
      if (contract === MODERATION_CHARTERS_CONTRACT_ID && p.documentTypeName === ELECTED_CHARTER
        && p.indexName === CONTEST_INDEX && indexed === targetContractId) {
        return Number(entry.timestampMs);
      }
    }
  }
  return null;
}

// ---- reads ---------------------------------------------------------------------

type VoteState = Awaited<ReturnType<EvoSDK['voting']['contestedResourceVoteState']>>;

/** What a contender's application says, read from its serialized document. */
type ApplicationReader = (serialized: Uint8Array) => Pick<ElectionContender, 'submittedCharterId' | 'members'> | null;

function toContest(state: VoteState, endsAtMs: number | null, readApplication: ApplicationReader | null = null, laterPages: readonly VoteState[] = []): ElectionContest {
  try {
    const contenders: ElectionContender[] = [state, ...laterPages].flatMap((page) => page.contenders ?? []).map((contender: {
      identityId?: unknown; voteTally?: number | undefined; serializedDocument?: Uint8Array; free?: () => void
    }) => {
      const application = contender.serializedDocument && readApplication ? readApplication(contender.serializedDocument) : null;
      const mapped = { identityId: identifierToBase58(contender.identityId) ?? '', votes: contender.voteTally ?? null, ...application };
      contender.free?.();
      return mapped;
    });
    const winner = state.winner;
    const block = winner?.block;
    const decided = winner
      ? { kind: winner.kind, identityId: identifierToBase58(winner.identityId) ?? null, decidedAtMs: block ? Number(block.timeMs) : null }
      : null;
    block?.free();
    winner?.free();
    return {
      contenders: contenders.sort((a, b) => (b.votes ?? 0) - (a.votes ?? 0)),
      abstainVotes: state.abstainVoteTally ?? null,
      lockVotes: state.lockVoteTally ?? null,
      winner: decided,
      endsAtMs,
    };
  } finally {
    state.free();
    for (const page of laterPages) page.free();
  }
}

/** The proposal and members a contender's application names; null when its bytes cannot be read. */
function readApplication(charters: DataContract, serialized: Uint8Array, platformVersion: PlatformVersion): Pick<ElectionContender, 'submittedCharterId' | 'members'> | null {
  try {
    const doc = Document.fromBytes(serialized, charters, ELECTED_CHARTER, platformVersion);
    try {
      const data = documentToPlainObject(doc);
      const submittedCharterId = identifierToBase58(data.submittedCharterId);
      return submittedCharterId ? { submittedCharterId, members: idList(data.members) } : null;
    } finally {
      doc.free();
    }
  } catch (error) {
    logger.warn('moderationElection: an application could not be read', error);
    return null;
  }
}

class ModerationElectionService {
  /** The seated team, or null when no charter is seated. Throws when the read fails. */
  async getSeatedTeam(targetContractId = YAPPR_CONTRACT_ID): Promise<SeatedTeam | null> {
    const sdk = await getEvoSdk();
    const team = await sdk.moderationCharters.team(targetContractId);
    if (!team) return null;
    try {
      return {
        electedCharterId: team.electedCharterId.toBase58(),
        submittedCharterId: team.submittedCharterId.toBase58(),
        leaderId: team.leaderId.toBase58(),
        members: team.members.map((id) => id.toBase58()),
        ...(team.electedMembers ? { electedMembers: team.electedMembers.map((id) => id.toBase58()) } : {}),
      };
    } finally {
      team.free();
    }
  }

  /** Every proposal filed for the contract, in filing order (paged, at most `max`). */
  async getProposals(targetContractId = YAPPR_CONTRACT_ID, max = 200): Promise<CharterProposal[]> {
    const sdk = await getEvoSdk();
    const proposals: CharterProposal[] = [];
    let startAfter: string | undefined;
    while (proposals.length < max) {
      const page = await sdk.moderationCharters.submittedCharters({ targetContractId, limit: 100, ...(startAfter ? { startAfter } : {}) });
      const docs = Array.from(page.values()).filter((doc) => !!doc);
      for (const doc of docs) proposals.push(toProposal(documentToPlainObject(doc)));
      if (docs.length < 100) break;
      startAfter = proposals[proposals.length - 1]?.id;
      if (!startAfter) break;
    }
    return proposals;
  }

  /**
   * The `reason` documents a proposal lists, in the proposal's order. A reason
   * that does not exist is skipped (it can never be cited); a READ failure
   * throws, so a caller never mistakes "could not read" for "lists none".
   */
  async getReasons(reasonIds: readonly string[]): Promise<CharterReason[]> {
    if (reasonIds.length === 0) return [];
    const sdk = await getEvoSdk();
    const docs = await Promise.all(reasonIds.map((id) => sdk.documents.get(MODERATION_CHARTERS_CONTRACT_ID, 'reason', id)));
    return docs.filter((doc) => !!doc).map((doc) => toReason(documentToPlainObject(doc)));
  }

  /**
   * The seated team (one read) and the reasons its proposal lists: what every
   * ban, suspension, warning and deletion the team signs must cite (41203).
   * `seated` is null when no team is seated (the interim is not bound). Any
   * read failure throws.
   */
  async getSeatedTeamAndReasons(targetContractId = YAPPR_CONTRACT_ID): Promise<{ seated: SeatedTeam | null; reasons: CharterReason[] }> {
    const seated = await this.getSeatedTeam(targetContractId);
    if (!seated) return { seated: null, reasons: [] };
    const sdk = await getEvoSdk();
    const proposal = await sdk.moderationCharters.submittedCharter(seated.submittedCharterId);
    if (!proposal) throw new Error(`the seated charter's proposal ${seated.submittedCharterId} could not be read`);
    return { seated, reasons: await this.getReasons(toProposal(documentToPlainObject(proposal)).reasonIds) };
  }

  /**
   * The contest for the seat now, or null when no charter has entered one yet
   * (the node answers a poll nobody opened with an empty state, not an error).
   * A failed vote-state read THROWS; a failed end-time read leaves `endsAtMs`
   * null and is reported in `endTimeFailed`.
   */
  async getContest(
    targetContractId = YAPPR_CONTRACT_ID, declaration: ElectedModerationDeclaration | null = null, chainTimeMs: number | null = null,
  ): Promise<{ contest: ElectionContest | null; endTimeFailed: boolean }> {
    const sdk = await getEvoSdk();
    const poll = { ...contestVotePoll(targetContractId), resultType: 'documentsAndVoteTally' as const, limit: CONTENDER_PAGE };
    const state = await sdk.voting.contestedResourceVoteState({ ...poll, includeLockedAndAbstaining: true });
    // Every contender, not the first page: an application guard must see them all (Platform allows 1,000).
    const laterPages: VoteState[] = [];
    try {
      for (let page = state.contenders ?? []; page.length === CONTENDER_PAGE && laterPages.length < MAX_CONTENDER_PAGES - 1;) {
        // The getter hands back a fresh wasm Identifier: freed once read.
        const lastId = page[page.length - 1].identityId;
        let startAtContenderId: string | null;
        try {
          startAtContenderId = identifierToBase58(lastId);
        } finally {
          lastId?.free?.();
        }
        if (!startAtContenderId) throw new Error('a contender without an identity id');
        const next = await sdk.voting.contestedResourceVoteState({ ...poll, startAtContenderId, startAtIncluded: false });
        laterPages.push(next);
        page = next.contenders ?? [];
      }
      if (laterPages.length === MAX_CONTENDER_PAGES - 1 && (laterPages[laterPages.length - 1].contenders?.length ?? 0) === CONTENDER_PAGE) {
        logger.warn('moderationElection: the contest filled every contender page; later contenders were not read');
      }
    } catch (error) {
      state.free();
      for (const page of laterPages) page.free();
      throw error;
    }
    let endTimeFailed = false;
    const readEnd = (lookback: boolean) => this.contestEnd(sdk, targetContractId, declaration, chainTimeMs, lookback).catch((error: unknown) => {
      logger.warn('moderationElection: vote poll end-date read failed', error);
      endTimeFailed = true;
      return null;
    });
    let endsAtMs = await readEnd(true);
    const charters = [state, ...laterPages].some((page) => page.contenders?.some((contender: { serializedDocument?: Uint8Array }) => contender.serializedDocument))
      ? await sdk.contracts.fetch(MODERATION_CHARTERS_CONTRACT_ID).catch(() => undefined)
      : undefined;
    let contest: ElectionContest;
    try {
      contest = toContest(state, endsAtMs, charters ? (serialized) => readApplication(charters, serialized, networkPlatformVersion(PlatformVersion, sdk)) : null, laterPages);
    } finally {
      charters?.free?.();
    }
    if (contest.contenders.length === 0 && !contest.winner) return { contest: null, endTimeFailed: false };
    // A contest past its end that a stalled chain has not closed lies before the lookback: read again from the start.
    if (endsAtMs === null && !endTimeFailed && chainTimeMs !== null && !contest.winner) {
      endsAtMs = await readEnd(false);
      contest = { ...contest, endsAtMs };
    }
    return { contest, endTimeFailed };
  }

  /**
   * The contest's end, from the vote-poll end-date index: pages forward in end
   * time (100 polls a page, at most {@link MAX_END_DATE_PAGES}) from the
   * earliest open poll, so a busy network with more than 100 open polls still
   * finds it. Each later page starts at the previous page's last timestamp,
   * passing its `timestampMs` bigint back as is (wasm-sdk 4.2.0-beta.7,
   * platform#5139; beta.5 and beta.6 refused every time bound).
   *
   * The walk stops at the latest time a live contest can end: the join and
   * vote windows from now (the proved chain time when known), plus
   * {@link END_DATE_SLACK_MS} for clock skew. So polls that end later, such as
   * DPNS name contests weeks out, are not paged through when this contract has
   * no contest. With chain time and `lookback`, the walk starts that slack
   * before it, skipping long-ended polls; a poll whose end has passed but that
   * a stalled chain has not yet closed is still this contract's contest, so
   * {@link getContest} reads again with the lower end open when that first
   * walk finds nothing for an undecided contest.
   */
  private async contestEnd(
    sdk: EvoSDK, targetContractId: string, declaration: ElectedModerationDeclaration | null, chainTimeMs: number | null, lookback: boolean,
  ): Promise<number | null> {
    // Anchored to the proved chain time when there is one (a device clock can be off), else this device's.
    const now = chainTimeMs ?? Date.now();
    const upper = declaration
      ? {
        endTimeMs: now + (declaration.joinWindowSeconds + declaration.voteWindowSeconds) * 1000 + END_DATE_SLACK_MS,
        endTimeIncluded: true,
      }
      : {};
    // With chain time, polls that ended more than the slack ago are skipped (they would only use up the page budget).
    let lower: { startTimeMs: bigint; startTimeIncluded: boolean } | null = chainTimeMs === null || !lookback
      ? null
      : { startTimeMs: BigInt(Math.max(0, Math.floor(chainTimeMs - END_DATE_SLACK_MS))), startTimeIncluded: true };
    for (let page = 0; page < MAX_END_DATE_PAGES; page++) {
      const entries = await sdk.voting.votePollsByEndDate({ ...lower, ...upper, orderAscending: true, limit: END_DATE_PAGE_POLLS });
      let first: bigint | null = null;
      let last: bigint | null = null;
      let polls = 0;
      let found: number | null = null;
      try {
        const plain = entries.map((entry) => ({
          timestampMs: entry.timestampMs,
          votePolls: entry.votePolls.map((poll: { toJSON?: () => unknown }) => poll.toJSON?.() ?? poll),
        }));
        found = contestEndFromPolls(plain, targetContractId);
        polls = plain.reduce((sum, entry) => sum + entry.votePolls.length, 0);
        if (plain.length > 0) {
          first = BigInt(plain[0].timestampMs);
          last = BigInt(plain[plain.length - 1].timestampMs);
        }
      } finally {
        for (const entry of entries) entry.free();
      }
      if (found !== null) return found;
      // The limit counts polls, not the timestamp groups they come back in.
      if (polls < END_DATE_PAGE_POLLS || first === null || last === null) return null;
      // A full page may have cut its last timestamp's group short, so the next
      // page reads that timestamp again. A page that is all one timestamp
      // cannot be advanced that way, so the walk then moves past it.
      lower = { startTimeMs: last, startTimeIncluded: first !== last };
    }
    return null;
  }

  /**
   * Everything the election status view shows, or null when the contract is not
   * elected. All election settings come from the registered target, including
   * network-specific windows and interim, never the committed template.
   */
  async getStatus(targetContractId = YAPPR_CONTRACT_ID): Promise<ElectionStatus | null> {
    const sdk = await getEvoSdk();
    // The proposals need nothing from the contract, so they are read beside it rather than after it.
    const proposalsRead = this.getProposals(targetContractId);
    proposalsRead.catch(() => undefined);
    const fetched = sdk.contracts.fetchWithProof
      ? await sdk.contracts.fetchWithProof(targetContractId)
      : { data: await sdk.contracts.fetch(targetContractId), metadata: null };
    const contract = fetched?.data;
    if (!contract) throw new Error('The election contract could not be read.');
    const chainTimeMs = Number(fetched?.metadata?.timeMs ?? NaN);
    let facts: ElectionFacts;
    try {
      facts = electionFactsOf(contract);
    } finally {
      contract.free();
    }
    const { declaration } = facts;
    if (!declaration) return null;
    let { createdAtMs } = facts;
    if (createdAtMs === null && sdk.contracts.getHistoryWithProof) {
      const history = await sdk.contracts.getHistoryWithProof({ dataContractId: targetContractId, startAtMs: 0, limit: 10 });
      const times = [...(history.data?.keys?.() ?? [])].map(Number).filter(Number.isFinite);
      createdAtMs = times.length > 0 ? Math.min(...times) : null;
      history.free?.();
    }
    const failures: ElectionReadFailure[] = [];
    /** A read whose failure is recorded (and logged) and whose fallback stands in as "unknown". */
    const attempt = <T>(what: ElectionReadFailure, read: Promise<T>, fallback: T): Promise<T> =>
      read.catch((error: unknown) => {
        logger.warn(`moderationElection: ${what} read failed`, error);
        failures.push(what);
        return fallback;
      });
    const electionOpensAtMs = declaration.electionDelaySeconds === null || createdAtMs === null
      ? null : createdAtMs + declaration.electionDelaySeconds * 1000;
    // Until applications open (by the chain's own clock) nobody can have applied:
    // there is no contest to read and no team to find, so neither is asked for.
    const unopened = electionOpensAtMs !== null && Number.isFinite(chainTimeMs) && chainTimeMs < electionOpensAtMs;
    const [proposals, contestRead, seated] = await Promise.all([
      attempt('proposals', proposalsRead, [] as CharterProposal[]),
      unopened ? { contest: null, endTimeFailed: false }
        : attempt('contest', this.getContest(targetContractId, declaration, Number.isFinite(chainTimeMs) ? chainTimeMs : null), { contest: null, endTimeFailed: false }),
      unopened ? null : attempt('seatedTeam', this.getSeatedTeam(targetContractId), null as SeatedTeam | null),
    ]);
    if (contestRead.endTimeFailed) failures.push('contestEnd');
    const seatedProposal = seated ? proposals.find((p) => p.id === seated.submittedCharterId) : undefined;
    const seatedReasons = !seated ? [] : await attempt('seatedReasons', seatedProposal
      ? this.getReasons(seatedProposal.reasonIds)
      : this.getSeatedTeamAndReasons(targetContractId).then((read) => read.reasons), [] as CharterReason[]);
    return { declaration, targetContractId, proposals, contest: contestRead.contest, seated, seatedReasons, failures,
      electionOpensAtMs, chainTimeMs: Number.isFinite(chainTimeMs) ? chainTimeMs : null };
  }
}

export const moderationElectionService = new ModerationElectionService();

const FAILURE_LABELS: Record<ElectionReadFailure, string> = {
  proposals: 'the filed proposals',
  contest: 'the contest for the seat',
  contestEnd: 'when voting ends',
  seatedTeam: 'the seated team',
  seatedReasons: 'the seated team\'s reasons',
};

/**
 * What the election view may claim, given what was read. Pure (unit-tested):
 * a phase is only stated when every read it rests on succeeded, so a
 * timed-out team read on a seated contract reads "Unknown", never "No
 * election yet"; `error` lists what could not be read, for a retry prompt.
 */
export function electionView(status: ElectionStatus | null, readFailed: boolean): { phase: string; error: string | null; emptyStateKnown: boolean } {
  if (!status) return { phase: readFailed ? 'Unknown' : 'Loading', error: readFailed ? 'Could not read the election state.' : null, emptyStateKnown: false };
  const failed = new Set(status.failures);
  const error = readFailed
    ? 'Could not refresh the election state. Showing the last successful read.'
    : status.failures.length === 0
    ? null
    : `Could not read ${status.failures.map((failure) => FAILURE_LABELS[failure]).join(', ')}. What is shown may be incomplete.`;
  let phase: string;
  if (status.seated) phase = 'Seated';
  else if (failed.has('seatedTeam')) phase = 'Unknown';
  else if (status.contest) phase = status.contest.winner ? 'Decided' : 'Voting';
  else if (failed.has('contest')) phase = 'Unknown';
  else if (status.proposals.length > 0) phase = 'Proposals filed';
  else if (failed.has('proposals')) phase = 'Unknown';
  else phase = 'No election yet';
  // "No team has applied / no contest yet" is only true when all three reads succeeded.
  const emptyStateKnown = !failed.has('seatedTeam') && !failed.has('contest') && !failed.has('proposals');
  return { phase, error, emptyStateKnown };
}
