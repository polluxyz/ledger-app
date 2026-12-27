/** 以既有 SQLite 連線保存人工決定。呼叫端須在驗權後使用同一個寫入交易。 */
import { createHash } from 'node:crypto';
import type {
  DatabaseSync,
  SQLInputValue,
  SQLOutputValue,
  StatementResultingChanges,
} from 'node:sqlite';
import { ACCOUNT_TYPES, CATEGORY_TYPES, INSTITUTION_IDS } from '@ledger/shared';
import type {
  BatchScope,
  DocumentScope,
  DraftValues,
  ReviewDecision,
  ReviewDecisionKey,
  ReviewProposal,
  ReviewSelection,
  ReviewState,
  ReviewWriteBasis,
  SaveReviewState,
} from './import-staging.types.js';

const columns = 'ledgerId, uploaderId, batchId';
const scopeFields = 'ledgerId TEXT NOT NULL, uploaderId TEXT NOT NULL, batchId TEXT NOT NULL';
const scoped = 'ledgerId = ? AND uploaderId = ? AND batchId = ?';
const batchParent = `FOREIGN KEY (${columns}) REFERENCES batches ON DELETE CASCADE`;
const documentParent = `FOREIGN KEY (${columns}, documentId) REFERENCES documents ON DELETE CASCADE`;
const tuple = (scope: BatchScope) => [scope.ledgerId, scope.uploaderId, scope.batchId];

/** 每次呼叫都會讀完或寫完才返回。不提供逐列讀取，避免讀到一半的查詢被另一次呼叫重設。 */
interface SharedStatement {
  all(...args: SQLInputValue[]): Row[];
  get(...args: SQLInputValue[]): Row | undefined;
  run(...args: SQLInputValue[]): StatementResultingChanges;
}
const statements = new WeakMap<DatabaseSync, Map<string, SharedStatement>>();

/**
 * 重用同一連線準備過的查詢。以連線為鍵，重啟後的新連線不會取得舊查詢。
 * SQL 只能由固定片段組成，值一律用參數傳入，保存的查詢數才有上限。
 */
export function statement(db: DatabaseSync, sql: string): SharedStatement {
  let shared = statements.get(db);
  if (!shared) statements.set(db, (shared = new Map()));
  let found = shared.get(sql);
  if (!found) {
    const prepared = db.prepare(sql);
    found = {
      all: (...args) => prepared.all(...args),
      get: (...args) => prepared.get(...args),
      run: (...args) => prepared.run(...args),
    };
    shared.set(sql, found);
  }
  return found;
}

export const reviewSchema = `
  CREATE TABLE IF NOT EXISTS review_state (
    ${scopeFields}, decisionVersion INTEGER NOT NULL, sourceVersion INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, PRIMARY KEY (${columns}), ${batchParent}
  );
  CREATE TABLE IF NOT EXISTS review_decisions (
    ${scopeFields}, documentId TEXT NOT NULL, subjectKind TEXT NOT NULL, subjectId TEXT NOT NULL,
    decisionKind TEXT NOT NULL, role TEXT NOT NULL, value TEXT NOT NULL, basisDigest TEXT NOT NULL,
    expiresAt INTEGER NOT NULL,
    PRIMARY KEY (${columns}, documentId, subjectKind, subjectId, decisionKind, role), ${documentParent}
  );
  CREATE TABLE IF NOT EXISTS review_selections (
    ${scopeFields}, draftId TEXT NOT NULL, groupId TEXT NOT NULL, mode TEXT NOT NULL, filter TEXT,
    decisionVersion INTEGER NOT NULL, basisDigest TEXT NOT NULL, expiresAt INTEGER NOT NULL,
    PRIMARY KEY (${columns}, draftId), ${batchParent}
  );
  CREATE INDEX IF NOT EXISTS review_state_expiry ON review_state (expiresAt);
  CREATE INDEX IF NOT EXISTS review_decision_expiry ON review_decisions (expiresAt);
  CREATE INDEX IF NOT EXISTS review_selection_expiry ON review_selections (expiresAt);
`;

export const reviewDeadlines = `
  SELECT expiresAt FROM review_state UNION ALL SELECT expiresAt FROM review_decisions
  UNION ALL SELECT expiresAt FROM review_selections`;

export class ReviewStoreError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const invalid = () => new ReviewStoreError(400, 'VALIDATION_FAILED', 'Invalid import review.');
const missing = () => new ReviewStoreError(404, 'NOT_FOUND', 'Import resource not found.');
const conflict = () =>
  new ReviewStoreError(409, 'IMPORT_VERSION_CONFLICT', 'Import review version changed.');
type Row = Record<string, SQLOutputValue>;
type Evidence = { digest: string; expiresAt: number };
type DecisionRow = ReviewDecision & { basisDigest: string; expiresAt: number };
type SelectionRow = ReviewSelection & {
  basisDigest: string;
  expiresAt: number;
  decisionVersion: number;
};

const keyFields = ['documentId', 'subjectKind', 'subjectId', 'decisionKind', 'role'];
const keySql = keyFields.map((part) => `${part} = ?`).join(' AND ');
const keyParts = (decision: ReviewDecisionKey) => [
  decision.documentId,
  decision.subjectKind,
  String(decision.subjectId),
  decision.decisionKind,
  'role' in decision ? decision.role : '',
];
const key = (decision: ReviewDecisionKey) => JSON.stringify(keyParts(decision));
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const isDigest = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const groupId = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-z:_-]{1,128}$/i.test(value);
const reason = (value: unknown): boolean =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= 300;

// SQLite 摘要用於暫存來源的重核。核對服務的摘要另涵蓋當下清單與候選。
const storedDigest = (local: string, review?: string) => (review ? `${local}:${review}` : local);
const publicDigest = (stored: string) => stored.split(':')[1] ?? stored;
const localDigest = (stored: string) => stored.split(':')[0];

function validateRetention(input: ReviewWriteBasis, now: number): void {
  if (input.basisDigest !== undefined && !isDigest(input.basisDigest)) throw invalid();
  if (input.expiresAt === undefined) return;
  if (!Number.isSafeInteger(input.expiresAt)) throw invalid();
  if (input.expiresAt <= now) throw conflict();
}

function fields(value: unknown, allowed: readonly string[]): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every((field) => allowed.includes(field))
  );
}

const uuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const ordinal = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) > 0;
const amount = (value: unknown): boolean =>
  typeof value === 'string' && /^-?[0-9]{1,64}$/.test(value);
const currency = (value: unknown): boolean => typeof value === 'string' && /^[A-Z]{3}$/.test(value);
const scale = (value: unknown): boolean =>
  Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 9;
const array = <T,>(value: unknown, valid: (item: unknown) => item is T): value is T[] =>
  Array.isArray(value) && value.length <= 2000 && [...value].every(valid);
const oneOf = (value: unknown, choices: readonly string[]): boolean =>
  typeof value === 'string' && choices.includes(value);
const subjectKinds: Record<
  ReviewDecision['decisionKind'],
  readonly ReviewDecision['subjectKind'][]
> = {
  MATCH: ['DRAFT'],
  PROPOSAL: ['PROPOSAL'],
  CORRECTION: ['DRAFT'],
  ROW_CORRECTION: ['SOURCE_ROW'],
  SKIP: ['DRAFT', 'SOURCE_ROW'],
  DUPLICATE: ['DRAFT'],
  TRANSFER: ['DRAFT'],
  SINGLE_TRANSFER: ['DRAFT'],
  REVIEWED: ['DRAFT'],
  DETAIL: ['DRAFT'],
  RECEIPT: ['DRAFT'],
  STATEMENT_CONTROL: ['DOCUMENT'],
};
const roles = ['ACCOUNT', 'TRANSFER_ACCOUNT', 'CATEGORY'];
const filters = [
  'READY',
  'NEEDS_DATA',
  'DUPLICATE',
  'NEEDS_MATCH',
  'RECONCILIATION_ISSUE',
  'SKIPPED',
  'POSTED',
  'UNDONE',
  'ALL',
];

function validateKey(input: ReviewDecisionKey, write: boolean): void {
  if (!fields(input, write ? [...keyFields, 'value', 'basisDigest', 'expiresAt'] : keyFields))
    throw invalid();
  const { documentId, subjectKind, subjectId, decisionKind } = input;
  const role = 'role' in input ? input.role : undefined;
  if (
    !uuid(documentId) ||
    typeof decisionKind !== 'string' ||
    !Object.hasOwn(subjectKinds, decisionKind) ||
    !subjectKinds[decisionKind].includes(subjectKind) ||
    (subjectKind === 'SOURCE_ROW' && !ordinal(subjectId)) ||
    ((subjectKind === 'PROPOSAL' || subjectKind === 'DOCUMENT') &&
      !uuid(subjectId) &&
      !isDigest(subjectId)) ||
    (subjectKind === 'DRAFT' && !uuid(subjectId)) ||
    (decisionKind === 'MATCH' ? !oneOf(role, roles) : 'role' in input)
  )
    throw invalid();
}

function validStatement(value: unknown): boolean {
  if (
    !fields(value, [
      'kind',
      'currency',
      'expectedMinor',
      'subtotalOrdinals',
      'openingMinor',
      'closingMinor',
      'openingOrdinal',
      'closingOrdinal',
      'reason',
    ]) ||
    !currency(value.currency)
  )
    return false;
  if (value.kind === 'NET') {
    return 'expectedMinor' in value
      ? fields(value, ['kind', 'currency', 'expectedMinor', 'reason']) &&
          amount(value.expectedMinor) &&
          reason(value.reason)
      : fields(value, ['kind', 'currency', 'subtotalOrdinals']) &&
          array(value.subtotalOrdinals, ordinal) &&
          value.subtotalOrdinals.length > 0 &&
          new Set(value.subtotalOrdinals).size === value.subtotalOrdinals.length;
  }
  if (value.kind !== 'BANK' && value.kind !== 'CARD') return false;
  return 'openingMinor' in value
    ? fields(value, ['kind', 'currency', 'openingMinor', 'closingMinor', 'reason']) &&
        amount(value.openingMinor) &&
        amount(value.closingMinor) &&
        reason(value.reason)
    : fields(value, ['kind', 'currency', 'openingOrdinal', 'closingOrdinal']) &&
        ordinal(value.openingOrdinal) &&
        ordinal(value.closingOrdinal) &&
        value.openingOrdinal !== value.closingOrdinal;
}

function validReceipt(value: unknown): boolean {
  if (
    !fields(value, ['mode', 'paidOrdinal', 'items', 'adjustments']) ||
    !ordinal(value.paidOrdinal) ||
    (value.mode !== undefined && !oneOf(value.mode, ['TOTAL', 'ITEMS', 'CATEGORY']))
  )
    return false;
  const item = (input: unknown): input is { ordinal: number } =>
    fields(input, ['ordinal', 'categoryId']) &&
    ordinal(input.ordinal) &&
    (input.categoryId === undefined || uuid(input.categoryId));
  const adjustment = (input: unknown): input is { ordinal: number; itemOrdinal: number } =>
    fields(input, ['ordinal', 'itemOrdinal', 'kind']) &&
    ordinal(input.ordinal) &&
    ordinal(input.itemOrdinal) &&
    (input.kind === 'DISCOUNT' || input.kind === 'TAX');
  return (
    array(value.items, item) &&
    (value.adjustments === undefined || array(value.adjustments, adjustment))
  );
}

function validProposal(value: unknown): boolean {
  if (
    !fields(value, ['kind', 'name', 'type', 'institutionId', 'draftIds']) ||
    typeof value.name !== 'string' ||
    !value.name.trim() ||
    value.name.length > 500 ||
    !array(value.draftIds, uuid) ||
    !value.draftIds.length ||
    new Set(value.draftIds).size !== value.draftIds.length
  )
    return false;
  if (value.kind === 'CATEGORY') {
    return !('institutionId' in value) && oneOf(value.type, CATEGORY_TYPES);
  }
  return (
    value.kind === 'ACCOUNT' &&
    oneOf(value.type, ACCOUNT_TYPES) &&
    (value.institutionId == null || oneOf(value.institutionId, INSTITUTION_IDS))
  );
}

const moneyFields = ['currency', 'amountMinor', 'minorUnitDigits'];
function validMoney(value: Record<string, unknown>): boolean {
  return (
    currency(value.currency) &&
    amount(value.amountMinor) &&
    (value.minorUnitDigits === undefined || scale(value.minorUnitDigits))
  );
}

function validDetail(value: unknown, draftId: string): boolean {
  if (
    !fields(value, [
      'merchant',
      'kind',
      'installment',
      'original',
      'settlement',
      'fee',
      'transferAccountId',
      'linkedTransferId',
    ]) ||
    (value.transferAccountId !== undefined &&
      (value.kind !== 'TRANSFER' ||
        !uuid(value.transferAccountId) ||
        value.linkedTransferId !== undefined)) ||
    (value.linkedTransferId !== undefined && !uuid(value.linkedTransferId)) ||
    (value.merchant !== undefined &&
      (typeof value.merchant !== 'string' || value.merchant.length > 300)) ||
    (value.kind !== undefined &&
      !oneOf(value.kind, ['TRANSFER', 'REFUND', 'FEE', 'EXPENSE', 'INCOME']))
  )
    return false;
  for (const money of [value.original, value.settlement]) {
    if (money !== undefined && (!fields(money, moneyFields) || !validMoney(money))) return false;
  }
  const { installment, fee } = value;
  if (
    installment !== undefined &&
    (!fields(installment, ['current', 'total', 'currentAmountMinor']) ||
      !ordinal(installment.current) ||
      !ordinal(installment.total) ||
      installment.current > installment.total ||
      !amount(installment.currentAmountMinor))
  )
    return false;
  return (
    fee === undefined ||
    (fields(fee, [...moneyFields, 'included', 'draftId']) &&
      validMoney(fee) &&
      typeof fee.included === 'boolean' &&
      (fee.draftId === undefined || (uuid(fee.draftId) && fee.draftId !== draftId)))
  );
}

function validValue(
  decision: ReviewDecision,
  validateDraftValues: (values: DraftValues) => void,
): boolean {
  const value: unknown = decision.value;
  switch (decision.decisionKind) {
    case 'CORRECTION':
      validateDraftValues(decision.value);
      return true;
    case 'ROW_CORRECTION':
      return (
        fields(value, [...moneyFields, 'reason']) &&
        reason(value.reason) &&
        (value.amountMinor === undefined || amount(value.amountMinor)) &&
        (value.currency === undefined || currency(value.currency)) &&
        (value.minorUnitDigits === undefined || scale(value.minorUnitDigits))
      );
    case 'MATCH':
      return (
        fields(value, ['kind', 'id', 'groupId']) &&
        (value.groupId === undefined || groupId(value.groupId)) &&
        (value.kind === 'DEFER'
          ? !('id' in value)
          : value.kind === 'PROPOSAL'
            ? uuid(value.id) || isDigest(value.id)
            : oneOf(value.kind, ['EXISTING', 'STAGED_PROPOSAL']) && uuid(value.id))
      );
    case 'PROPOSAL':
      return validProposal(value);
    case 'SKIP':
      return (
        typeof value === 'boolean' ||
        (decision.subjectKind === 'DRAFT' &&
          fields(value, ['transactionId']) &&
          uuid(value.transactionId))
      );
    case 'REVIEWED':
    case 'SINGLE_TRANSFER':
      return typeof value === 'boolean';
    case 'DUPLICATE':
      return value === 'KEEP' || value === 'SKIP';
    case 'TRANSFER':
      return (
        fields(value, ['toDraftId', 'existingId']) &&
        uuid(value.toDraftId) &&
        value.toDraftId !== decision.subjectId &&
        (value.existingId === undefined || uuid(value.existingId))
      );
    case 'DETAIL':
      return validDetail(value, decision.subjectId);
    case 'RECEIPT':
      return validReceipt(value);
    case 'STATEMENT_CONTROL':
      return validStatement(value);
  }
}

function decodeDecision(row: Row): DecisionRow {
  const { documentId, subjectKind, subjectId, decisionKind, role, value, basisDigest, expiresAt } =
    row;
  return {
    documentId,
    subjectKind,
    subjectId: subjectKind === 'SOURCE_ROW' ? Number(subjectId) : subjectId,
    decisionKind,
    ...(role ? { role } : {}),
    value: JSON.parse(String(value)) as unknown,
    basisDigest,
    expiresAt,
  } as DecisionRow;
}

function decodeSelection(row: Row): SelectionRow {
  const { draftId, groupId, mode, filter, basisDigest, expiresAt, decisionVersion } = row;
  return {
    draftId,
    groupId,
    mode,
    ...(filter ? { filter } : {}),
    basisDigest,
    expiresAt,
    decisionVersion,
  } as SelectionRow;
}

/** 只取同批證據。摘要綁定草稿、來源位置與現有配對。 */
class ReviewBasis {
  private readonly db: DatabaseSync;
  private readonly args: string[];
  private readonly now: number;
  private readonly draftCache = new Map<
    string,
    Evidence & { documentId: string; ordinals: number[] }
  >();
  private readonly byDocument = new Map<string, DecisionRow[]>();
  private readonly proposals = new Map<string, DecisionRow & { decisionKind: 'PROPOSAL' }>();

  constructor(db: DatabaseSync, args: string[], now: number, decisions: Iterable<DecisionRow>) {
    this.db = db;
    this.args = args;
    this.now = now;
    for (const decision of decisions) {
      if (decision.expiresAt <= now) continue;
      let list = this.byDocument.get(decision.documentId);
      if (!list) this.byDocument.set(decision.documentId, (list = []));
      list.push(decision);
      if (decision.decisionKind === 'PROPOSAL') {
        this.proposals.set(this.proposalKey(decision.documentId, decision.subjectId), decision);
      }
    }
  }

  private proposalKey(documentId: string, proposalId: string): string {
    return documentId + '/' + proposalId;
  }

  private document(id: string): void {
    if (
      !statement(
        this.db,
        `SELECT 1 FROM documents WHERE ${scoped}
      AND documentId = ? AND status <> 'CANCELLED'`,
      ).get(...this.args, id)
    )
      throw missing();
  }

  private source(documentId: string, ordinal: number): Evidence {
    // 有效草稿引用的來源列可超過來源原期限，與 S2 的讀取規則一致。
    const row = statement(
      this.db,
      `
      SELECT payload, disposition, max(expiresAt, coalesce((
        SELECT max(d.expiresAt) FROM draft_sources s JOIN drafts d USING (${columns})
        WHERE s.draftId = d.id AND s.ledgerId = r.ledgerId AND s.uploaderId = r.uploaderId
          AND s.batchId = r.batchId AND s.documentId = r.documentId AND s.ordinal = r.ordinal
      ), 0)) AS expiresAt FROM source_rows r WHERE ${scoped} AND documentId = ? AND ordinal = ?
    `,
    ).get(...this.args, documentId, ordinal);
    if (!row || Number(row.expiresAt) <= this.now) throw missing();
    const positions = statement(
      this.db,
      `SELECT payload FROM positions WHERE ${scoped}
      AND documentId = ? AND ordinal = ? ORDER BY positionOrdinal`,
    ).all(...this.args, documentId, ordinal);
    return {
      digest: digest([documentId, ordinal, row.payload, row.disposition, positions]),
      expiresAt: Number(row.expiresAt),
    };
  }

  private stagedProposal(id: string): Evidence & { kind: string } {
    const row = statement(
      this.db,
      `SELECT payload, expiresAt FROM proposals WHERE ${scoped}
      AND id = ? AND expiresAt > ?`,
    ).get(...this.args, id, this.now);
    if (!row) throw missing();
    const { kind } = JSON.parse(String(row.payload)) as { kind: string };
    return { digest: digest([id, row.payload]), expiresAt: Number(row.expiresAt), kind };
  }

  private draft(id: string, documentId?: string) {
    let result = this.draftCache.get(id);
    if (!result) {
      const row = statement(
        this.db,
        `SELECT documentId, groupId, payload, expiresAt FROM drafts
        WHERE ${scoped} AND id = ? AND expiresAt > ?`,
      ).get(...this.args, id, this.now);
      if (!row) throw missing();
      const owner = String(row.documentId);
      this.document(owner);
      const ordinals = statement(
        this.db,
        `SELECT ordinal FROM draft_sources WHERE ${scoped}
        AND documentId = ? AND draftId = ? ORDER BY ordinal`,
      )
        .all(...this.args, owner, id)
        .map(({ ordinal }) => Number(ordinal));
      if (!ordinals.length) throw missing();
      const sources = ordinals.map((ordinal) => this.source(owner, ordinal));
      const matches = statement(
        this.db,
        `SELECT role, targetKind, targetId, reason, selectionReason
        FROM matches WHERE ${scoped} AND draftId = ? ORDER BY role, targetKind, targetId`,
      ).all(...this.args, id);
      result = {
        documentId: owner,
        ordinals,
        digest: digest([
          id,
          row.groupId,
          row.payload,
          sources.map(({ digest }) => digest),
          matches,
        ]),
        expiresAt: Math.min(Number(row.expiresAt), ...sources.map(({ expiresAt }) => expiresAt)),
      };
      this.draftCache.set(id, result);
    }
    if (documentId !== undefined && documentId !== result.documentId) throw missing();
    return result;
  }

  private selectedProposals(draftId: string): Evidence[] {
    const draft = this.draft(draftId);
    const overridden = new Set<string>(
      (this.byDocument.get(draft.documentId) ?? []).flatMap((decision) =>
        decision.decisionKind === 'MATCH' && decision.subjectId === draftId ? [decision.role] : [],
      ),
    );
    return statement(
      this.db,
      `SELECT proposalId, role FROM matches WHERE ${scoped}
      AND draftId = ? AND selectionReason IS NOT NULL AND proposalId IS NOT NULL`,
    )
      .all(...this.args, draftId)
      .filter(({ role }) => !overridden.has(String(role)))
      .map(({ proposalId }) => this.stagedProposal(String(proposalId)));
  }

  private related(draftId: string): Evidence[] {
    const draft = this.draft(draftId);
    return (this.byDocument.get(draft.documentId) ?? [])
      .filter(
        ({ subjectKind, subjectId, decisionKind }) =>
          decisionKind !== 'REVIEWED' &&
          ((subjectKind === 'DRAFT' && subjectId === draftId) ||
            (subjectKind === 'SOURCE_ROW' && draft.ordinals.includes(subjectId)) ||
            subjectKind === 'DOCUMENT'),
      )
      .sort((left, right) => key(left).localeCompare(key(right)))
      .map((entry) => ({
        digest: digest([key(entry), entry.value, entry.basisDigest]),
        expiresAt: entry.expiresAt,
      }));
  }

  private combine(evidence: Evidence[]): Evidence {
    return {
      digest: digest(evidence.map(({ digest }) => digest)),
      expiresAt: evidence.reduce(
        (earliest, { expiresAt }) => Math.min(earliest, expiresAt),
        Infinity,
      ),
    };
  }

  decision(decision: ReviewDecision): Evidence {
    const { documentId } = decision;
    const evidence: Evidence[] = [];
    this.document(documentId);
    if (decision.subjectKind === 'DRAFT') evidence.push(this.draft(decision.subjectId, documentId));
    if (decision.subjectKind === 'SOURCE_ROW')
      evidence.push(this.source(documentId, decision.subjectId));
    switch (decision.decisionKind) {
      case 'PROPOSAL':
        for (const id of [...decision.value.draftIds].sort())
          evidence.push(this.draft(id, documentId));
        break;
      case 'MATCH': {
        const { value } = decision;
        const kind = decision.role === 'CATEGORY' ? 'CATEGORY' : 'ACCOUNT';
        if (value.kind === 'PROPOSAL') {
          const proposal = this.proposals.get(this.proposalKey(documentId, value.id));
          if (
            !proposal ||
            proposal.value.kind !== kind ||
            !proposal.value.draftIds.includes(decision.subjectId)
          )
            throw missing();
          evidence.push({
            digest: digest([proposal.subjectId, proposalFields(proposal.value)]),
            expiresAt: proposal.expiresAt,
          });
        }
        if (value.kind === 'STAGED_PROPOSAL') {
          const proposal = this.stagedProposal(value.id);
          if (proposal.kind !== kind) throw missing();
          evidence.push(proposal);
        }
        break;
      }
      case 'TRANSFER':
        evidence.push(this.draft(decision.value.toDraftId));
        break;
      case 'DETAIL':
        if (decision.value.fee?.draftId) evidence.push(this.draft(decision.value.fee.draftId));
        break;
      case 'STATEMENT_CONTROL': {
        const control = decision.value;
        const ordinals =
          'subtotalOrdinals' in control
            ? control.subtotalOrdinals
            : 'openingOrdinal' in control
              ? [control.openingOrdinal, control.closingOrdinal]
              : statement(
                  this.db,
                  `SELECT ordinal FROM source_rows WHERE ${scoped} AND documentId = ?
            ORDER BY ordinal`,
                )
                  .all(...this.args, documentId)
                  .map(({ ordinal }) => Number(ordinal));
        evidence.push(...ordinals.map((ordinal) => this.source(documentId, ordinal)));
        break;
      }
      case 'RECEIPT': {
        const { paidOrdinal, items, adjustments } = decision.value;
        const ordinals = new Set([
          paidOrdinal,
          ...items.map(({ ordinal }) => ordinal),
          ...(adjustments ?? []).flatMap(({ ordinal, itemOrdinal }) => [ordinal, itemOrdinal]),
        ]);
        evidence.push(...[...ordinals].map((ordinal) => this.source(documentId, ordinal)));
        break;
      }
      case 'REVIEWED':
        evidence.push(
          ...this.selectedProposals(decision.subjectId),
          ...this.related(decision.subjectId),
        );
        break;
    }
    if (!evidence.length) throw missing();
    return this.combine(evidence);
  }

  selection(group: readonly ReviewSelection[]): Evidence {
    return this.combine(
      group.flatMap(({ draftId }) => [
        this.draft(draftId),
        ...this.selectedProposals(draftId),
        ...this.related(draftId),
      ]),
    );
  }
}

const proposalFields = ({ kind, name, type, ...rest }: ReviewProposal) => [
  kind,
  name,
  type,
  'institutionId' in rest ? (rest.institutionId ?? null) : null,
];

function selectionGroups<T extends ReviewSelection>(selections: Iterable<T>): Map<string, T[]> {
  const result = new Map<string, T[]>();
  for (const item of selections) {
    let group = result.get(item.groupId);
    if (!group) result.set(item.groupId, (group = []));
    group.push(item);
  }
  for (const group of result.values())
    group.sort((left, right) => left.draftId.localeCompare(right.draftId));
  return result;
}

function tryEvidence(read: () => Evidence): Evidence | undefined {
  try {
    return read();
  } catch (error) {
    if (error instanceof ReviewStoreError && error.status === 404) return undefined;
    throw error;
  }
}

/** 版本比對與全部寫入由 S2 工作執行緒的交易保護。 */
export class ReviewStore {
  private readonly db: DatabaseSync;
  private readonly generation: string;
  private readonly validateDraftValues: (values: DraftValues) => void;

  constructor(
    db: DatabaseSync,
    generation: string,
    validateDraftValues: (values: DraftValues) => void,
  ) {
    this.db = db;
    this.generation = generation;
    this.validateDraftValues = validateDraftValues;
  }

  private state(args: string[]): Row | undefined {
    return statement(this.db, `SELECT * FROM review_state WHERE ${scoped}`).get(...args);
  }

  private decisions(args: string[]): DecisionRow[] {
    return statement(
      this.db,
      `SELECT * FROM review_decisions WHERE ${scoped}
      ORDER BY documentId, subjectKind, subjectId, decisionKind, role`,
    )
      .all(...args)
      .map(decodeDecision);
  }

  private selections(args: string[]): SelectionRow[] {
    return statement(this.db, `SELECT * FROM review_selections WHERE ${scoped} ORDER BY draftId`)
      .all(...args)
      .map(decodeSelection);
  }

  private deleteDecision(args: string[], decision: ReviewDecisionKey): void {
    statement(this.db, `DELETE FROM review_decisions WHERE ${scoped} AND ${keySql}`).run(
      ...args,
      ...keyParts(decision),
    );
  }

  sourceChanged(scope: BatchScope, now: number): void {
    statement(
      this.db,
      `UPDATE review_state SET sourceVersion = sourceVersion + 1, updatedAt = ?
      WHERE ${scoped}`,
    ).run(now, ...tuple(scope));
  }

  /** 已被另一份核對文件引用時，把既有提案交給存續文件。期限沿用原值。 */
  retainStagedProposals(scope: DocumentScope, now: number): void {
    const args = tuple(scope);
    const links = statement(
      this.db,
      `
      SELECT min(r.documentId) AS nextDocument, p.id AS proposalId
      FROM review_decisions r JOIN proposals p USING (${columns})
      WHERE p.ledgerId = ? AND p.uploaderId = ? AND p.batchId = ? AND p.documentId = ?
        AND r.documentId <> p.documentId AND r.expiresAt > ?
        AND r.decisionKind = 'MATCH' AND json_extract(r.value, '$.kind') = 'STAGED_PROPOSAL'
        AND json_extract(r.value, '$.id') = p.id
      GROUP BY p.id
    `,
    ).all(...args, scope.documentId, now);
    const move = statement(
      this.db,
      `UPDATE proposals SET documentId = ? WHERE ${scoped} AND id = ?`,
    );
    for (const { nextDocument, proposalId } of links)
      move.run(nextDocument ?? null, ...args, proposalId ?? null);
  }

  read(scope: BatchScope, sourceVersion: number, now: number): ReviewState {
    const args = tuple(scope);
    const state = this.state(args);
    const storedDecisions = this.decisions(args).filter(({ expiresAt }) => expiresAt > now);
    const basis = new ReviewBasis(this.db, args, now, storedDecisions);
    const decisionVersion = Number(state?.decisionVersion ?? 0);
    const decisions = storedDecisions.flatMap((entry) => {
      const current = tryEvidence(() => basis.decision(entry));
      return current
        ? [
            {
              ...entry,
              basisDigest: publicDigest(entry.basisDigest),
              requiresReview: localDigest(entry.basisDigest) !== current.digest,
            },
          ]
        : [];
    });
    const selections = [...selectionGroups(this.selections(args)).values()]
      .flatMap((group) => {
        if (group.some(({ expiresAt }) => expiresAt <= now)) return [];
        const current = tryEvidence(() => basis.selection(group));
        return current
          ? group.map((entry) => ({
              ...entry,
              basisDigest: publicDigest(entry.basisDigest),
              requiresReview:
                localDigest(entry.basisDigest) !== current.digest ||
                entry.decisionVersion !== decisionVersion,
            }))
          : [];
      })
      .sort((left, right) => left.draftId.localeCompare(right.draftId));
    return {
      version: {
        generation: this.generation,
        sourceVersion: Number(state?.sourceVersion ?? sourceVersion),
        decisionVersion,
      },
      updatedAt: state ? Number(state.updatedAt) : null,
      expiresAt: state ? Number(state.expiresAt) : null,
      decisions,
      selections,
    };
  }

  save(
    scope: BatchScope,
    sourceVersion: number,
    now: number,
    update: SaveReviewState,
    horizon: number,
  ): ReviewState {
    if (
      !fields(update, ['expected', 'decisions', 'removeDecisions', 'selections']) ||
      !fields(update.expected, ['generation', 'sourceVersion', 'decisionVersion', 'validUntil'])
    )
      throw invalid();
    const args = tuple(scope);
    const state = this.state(args);
    const priorVersion = Number(state?.decisionVersion ?? 0);
    const { validUntil } = update.expected;
    if (validUntil !== undefined && !Number.isSafeInteger(validUntil)) throw invalid();
    if (
      update.expected.generation !== this.generation ||
      update.expected.sourceVersion !== sourceVersion ||
      update.expected.decisionVersion !== priorVersion ||
      (validUntil !== undefined && validUntil <= now)
    )
      throw conflict();
    const decisions = update.decisions === undefined ? [] : update.decisions;
    const removals = update.removeDecisions === undefined ? [] : update.removeDecisions;
    const selections = update.selections;
    if (
      !Array.isArray(decisions) ||
      !Array.isArray(removals) ||
      decisions.length + removals.length > 24_000 ||
      (selections !== undefined && (!Array.isArray(selections) || selections.length > 2000))
    )
      throw invalid();
    for (const decision of decisions) {
      validateKey(decision, true);
      validateRetention(decision, now);
      if (!validValue(decision, this.validateDraftValues)) throw invalid();
    }
    for (const removal of removals) validateKey(removal, false);
    const changed = [...decisions, ...removals].map(key);
    if (new Set(changed).size !== changed.length) throw invalid();
    for (const item of selections ?? []) {
      if (
        !fields(item, ['draftId', 'groupId', 'mode', 'filter', 'basisDigest', 'expiresAt']) ||
        !uuid(item.draftId) ||
        !groupId(item.groupId) ||
        (item.mode === 'EXPLICIT'
          ? item.filter !== undefined && !oneOf(item.filter, filters)
          : item.mode !== 'ALL_FILTERED' || !oneOf(item.filter, filters))
      )
        throw invalid();
      validateRetention(item, now);
    }
    if (selections && new Set(selections.map(({ draftId }) => draftId)).size !== selections.length)
      throw invalid();

    const previous = new Map(this.decisions(args).map((entry) => [key(entry), entry]));
    const priorSelections = new Map(
      this.selections(args).map((entry) => [entry.draftId, entry.expiresAt]),
    );
    const records = new Map(previous);
    for (const removal of removals) {
      if (!records.delete(key(removal))) throw missing();
      this.deleteDecision(args, removal);
    }
    const upsertDecision = statement(
      this.db,
      `INSERT INTO review_decisions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (${columns}, documentId, subjectKind, subjectId, decisionKind, role)
      DO UPDATE SET value = excluded.value, basisDigest = excluded.basisDigest, expiresAt = excluded.expiresAt`,
    );
    const persist = (decision: ReviewDecision & ReviewWriteBasis, basis: ReviewBasis): void => {
      const evidence = basis.decision(decision);
      const expiresAt = Math.min(
        evidence.expiresAt,
        decision.expiresAt ?? Infinity,
        previous.get(key(decision))?.expiresAt ?? Infinity,
      );
      const row = {
        ...decision,
        basisDigest: storedDigest(evidence.digest, decision.basisDigest),
        expiresAt,
      };
      records.set(key(decision), row);
      upsertDecision.run(
        ...args,
        ...keyParts(row),
        JSON.stringify(row.value),
        row.basisDigest,
        expiresAt,
      );
    };
    const buildBasis = () => new ReviewBasis(this.db, args, now, records.values());
    const proposalBasis = buildBasis();
    for (const decision of decisions.filter(({ decisionKind }) => decisionKind === 'PROPOSAL')) {
      persist(decision, proposalBasis);
    }
    const shared = new Map<string, string>();
    for (const proposal of records.values()) {
      if (proposal.decisionKind !== 'PROPOSAL') continue;
      const signature = JSON.stringify(proposalFields(proposal.value));
      const other = shared.get(proposal.subjectId);
      if (other !== undefined && other !== signature) throw conflict();
      shared.set(proposal.subjectId, signature);
    }
    const draftBasis = buildBasis();
    for (const decision of decisions) {
      if (decision.decisionKind !== 'PROPOSAL' && decision.decisionKind !== 'REVIEWED')
        persist(decision, draftBasis);
    }
    this.prune(scope, now, false);
    const liveBasis = new ReviewBasis(this.db, args, now, this.decisions(args));
    for (const decision of decisions.filter(({ decisionKind }) => decisionKind === 'REVIEWED')) {
      persist(decision, liveBasis);
    }

    const version = priorVersion + 1;
    if (selections) {
      const basis = new ReviewBasis(this.db, args, now, this.decisions(args));
      statement(this.db, `DELETE FROM review_selections WHERE ${scoped}`).run(...args);
      const insert = statement(
        this.db,
        'INSERT INTO review_selections VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      for (const group of selectionGroups(selections).values()) {
        const evidence = basis.selection(group);
        const expiresAt = Math.min(
          evidence.expiresAt,
          ...group.map(({ draftId, expiresAt }) =>
            Math.min(expiresAt ?? Infinity, priorSelections.get(draftId) ?? Infinity),
          ),
        );
        for (const item of group) {
          insert.run(
            ...args,
            item.draftId,
            item.groupId,
            item.mode,
            item.filter ?? null,
            version,
            storedDigest(evidence.digest, item.basisDigest),
            expiresAt,
          );
        }
      }
    }
    statement(
      this.db,
      `INSERT INTO review_state VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (${columns}) DO UPDATE SET decisionVersion = excluded.decisionVersion,
      sourceVersion = excluded.sourceVersion, updatedAt = excluded.updatedAt, expiresAt = excluded.expiresAt`,
    ).run(...args, version, sourceVersion, now, horizon);
    return this.read(scope, sourceVersion, now);
  }

  /** 取消可能切斷另一份文件的轉帳或提案引用。先清決定，再清選取。 */
  prune(scope: BatchScope, now: number, bump = true): void {
    const args = tuple(scope);
    const stored = this.decisions(args);
    let changed = false;
    const shorten = statement(
      this.db,
      `UPDATE review_decisions SET expiresAt = ? WHERE ${scoped} AND ${keySql}`,
    );
    const erase = (entries: DecisionRow[], basis: ReviewBasis) => {
      for (const entry of entries) {
        const current =
          entry.expiresAt > now ? tryEvidence(() => basis.decision(entry)) : undefined;
        if (!current) {
          this.deleteDecision(args, entry);
          changed = true;
        } else if (current.expiresAt < entry.expiresAt) {
          shorten.run(current.expiresAt, ...args, ...keyParts(entry));
          changed = true;
        }
      }
    };
    const firstBasis = new ReviewBasis(this.db, args, now, stored);
    erase(
      stored.filter(({ decisionKind }) => decisionKind === 'PROPOSAL'),
      firstBasis,
    );
    const secondBasis = new ReviewBasis(this.db, args, now, this.decisions(args));
    erase(
      stored.filter(
        ({ decisionKind }) => decisionKind !== 'PROPOSAL' && decisionKind !== 'REVIEWED',
      ),
      secondBasis,
    );
    const selectionBasis = new ReviewBasis(this.db, args, now, this.decisions(args));
    erase(
      stored.filter(({ decisionKind }) => decisionKind === 'REVIEWED'),
      selectionBasis,
    );
    for (const group of selectionGroups(this.selections(args)).values()) {
      const current = group.some(({ expiresAt }) => expiresAt <= now)
        ? undefined
        : tryEvidence(() => selectionBasis.selection(group));
      const groupId = group[0]!.groupId;
      if (!current) {
        statement(this.db, `DELETE FROM review_selections WHERE ${scoped} AND groupId = ?`).run(
          ...args,
          groupId,
        );
        changed = true;
      } else if (group.some(({ expiresAt }) => expiresAt > current.expiresAt)) {
        statement(
          this.db,
          `UPDATE review_selections SET expiresAt = min(expiresAt, ?)
          WHERE ${scoped} AND groupId = ?`,
        ).run(current.expiresAt, ...args, groupId);
        changed = true;
      }
    }
    if (changed && bump) {
      statement(
        this.db,
        `UPDATE review_state SET decisionVersion = decisionVersion + 1, updatedAt = ?
        WHERE ${scoped}`,
      ).run(now, ...args);
    }
  }

  expired(now: number): BatchScope[] {
    return statement(
      this.db,
      `SELECT DISTINCT ${columns} FROM (
      SELECT ${columns}, expiresAt FROM review_decisions UNION ALL
      SELECT ${columns}, expiresAt FROM review_selections
    ) WHERE expiresAt <= ?`,
    ).all(now) as unknown as BatchScope[];
  }

  removeExpiredState(now: number): BatchScope[] {
    return statement(
      this.db,
      `DELETE FROM review_state WHERE expiresAt <= ? RETURNING ${columns}`,
    ).all(now) as unknown as BatchScope[];
  }
}
