const { constants: C } = process.getBuiltinModule('node:sqlite') as unknown as { constants: Record<string, number> }

export type SqlProfile = 'RO' | 'RW'
export type TableAccess = { owner: string; rowWrite: 'owner' | 'shared' }
export type Ownership = { agentName: string; tables: Map<string, TableAccess>; created: Set<string>; dropped: Set<string>; appendOnly: Set<string> }
export type AuthorizerContext = { txnStep: boolean; schemaChange: boolean; ownership?: Ownership }
export type Authorizer = (code: number, arg1: string | null, arg2: string | null) => number

const SQLITE_OWN_TABLES = new Set(['sqlite_master', 'sqlite_schema', 'sqlite_temp_master', 'sqlite_temp_schema', 'sqlite_sequence'])
const SEQUENCE_TABLE = 'sqlite_sequence'
const HIDDEN_READS = new Set(['dbstat'])
const READ_ONLY_PRAGMA = 'data_version'

export function isInternalName(name: string | null): boolean {
    const lower = (name ?? '').toLowerCase()
    return lower.startsWith('_rerun_') || (lower.startsWith('sqlite_') && !SQLITE_OWN_TABLES.has(lower))
}


const ALLOWED_FUNCTIONS = new Set([
    'abs', 'char', 'coalesce', 'concat', 'concat_ws', 'format', 'glob', 'hex', 'ifnull', 'iif', 'if', 'instr', 'length', 'like', 'likelihood', 'likely', 'lower', 'ltrim', 'max', 'min', 'nullif', 'octet_length', 'printf', 'quote', 'random', 'randomblob', 'replace', 'round', 'rtrim', 'sign', 'substr', 'substring', 'trim', 'typeof', 'unhex', 'unicode', 'unlikely', 'upper', 'zeroblob', 'changes', 'total_changes', 'last_insert_rowid', 'sqlite_version',
    'avg', 'count', 'group_concat', 'string_agg', 'sum', 'total',
    'row_number', 'rank', 'dense_rank', 'percent_rank', 'cume_dist', 'ntile', 'lag', 'lead', 'first_value', 'last_value', 'nth_value',
    'date', 'time', 'datetime', 'julianday', 'unixepoch', 'strftime', 'timediff', 'current_timestamp', 'current_date', 'current_time',
    'match', 'bm25', 'highlight', 'snippet',
    '->', '->>', 'json', 'jsonb', 'json_array', 'json_array_length', 'json_extract', 'json_insert', 'json_object', 'json_patch', 'json_remove', 'json_replace', 'json_set', 'json_type', 'json_valid', 'json_quote', 'json_group_array', 'json_group_object', 'json_each', 'json_tree',
    'acos', 'asin', 'atan', 'atan2', 'ceil', 'ceiling', 'cos', 'degrees', 'exp', 'floor', 'ln', 'log', 'log10', 'log2', 'mod', 'pi', 'pow', 'power', 'radians', 'sin', 'sqrt', 'tan', 'trunc',
    'sqlite_rename_table', 'sqlite_rename_column', 'sqlite_rename_test', 'sqlite_rename_quotefix', 'sqlite_drop_column',
])

const ALWAYS = new Set([C.SQLITE_SELECT, C.SQLITE_RECURSIVE])
const WRITE_ON_ARG1 = new Set([C.SQLITE_INSERT, C.SQLITE_UPDATE, C.SQLITE_DELETE, C.SQLITE_CREATE_TABLE, C.SQLITE_DROP_TABLE, C.SQLITE_CREATE_VIEW, C.SQLITE_DROP_VIEW, C.SQLITE_REINDEX])
const WRITE_ON_ARG2 = new Set([C.SQLITE_CREATE_INDEX, C.SQLITE_DROP_INDEX, C.SQLITE_DROP_TRIGGER, C.SQLITE_ALTER_TABLE])
const ROW_CHANGES = new Set([C.SQLITE_UPDATE, C.SQLITE_DELETE])
const TABLE_SCHEMA_CHANGES = new Set([C.SQLITE_CREATE_TABLE, C.SQLITE_DROP_TABLE, C.SQLITE_ALTER_TABLE])
const OWNER_SCHEMA_CHANGES = new Set([C.SQLITE_DROP_TABLE, C.SQLITE_ALTER_TABLE, C.SQLITE_CREATE_INDEX, C.SQLITE_DROP_INDEX])

function ownershipAllows(code: number, table: string, ownership: Ownership | undefined): boolean {
    if (!ownership || table.toLowerCase().startsWith('sqlite_')) return true
    const access = ownership.tables.get(table.toLowerCase())
    const allowed = !access || access.owner === ownership.agentName || (ROW_CHANGES.has(code) ? access.rowWrite === 'shared' : !OWNER_SCHEMA_CHANGES.has(code))
    if (allowed && access && code === C.SQLITE_INSERT && access.owner !== ownership.agentName && access.rowWrite === 'owner') ownership.appendOnly.add(table)
    if (allowed && code === C.SQLITE_CREATE_TABLE) ownership.created.add(table)
    if (allowed && code === C.SQLITE_DROP_TABLE) ownership.dropped.add(table)
    return allowed
}

function writeTarget(code: number, arg1: string | null, arg2: string | null): string | null {
    if (WRITE_ON_ARG1.has(code)) return arg1
    if (WRITE_ON_ARG2.has(code)) return arg2
    return null
}

export function authorizerFor(profile: SqlProfile, ctx: AuthorizerContext): Authorizer {
    return (code, arg1, arg2) => {
        if (ctx.txnStep || ALWAYS.has(code)) return C.SQLITE_OK
        if (code === C.SQLITE_READ) return isInternalName(arg1) || HIDDEN_READS.has((arg1 ?? '').toLowerCase()) ? C.SQLITE_DENY : C.SQLITE_OK
        if (code === C.SQLITE_FUNCTION) return ALLOWED_FUNCTIONS.has((arg2 ?? '').toLowerCase()) ? C.SQLITE_OK : C.SQLITE_DENY
        if (code === C.SQLITE_PRAGMA) return (arg1 ?? '').toLowerCase() === READ_ONLY_PRAGMA && arg2 === null ? C.SQLITE_OK : C.SQLITE_DENY
        if (profile !== 'RW') return C.SQLITE_DENY
        const target = writeTarget(code, arg1, arg2)
        if (target === null || isInternalName(target)) return C.SQLITE_DENY
        if (target.toLowerCase() === SEQUENCE_TABLE) return code !== C.SQLITE_INSERT && ctx.schemaChange ? C.SQLITE_OK : C.SQLITE_DENY
        if (!ownershipAllows(code, target, ctx.ownership)) return C.SQLITE_DENY
        if (TABLE_SCHEMA_CHANGES.has(code)) ctx.schemaChange = true
        return C.SQLITE_OK
    }
}
