/**
 * 库成员表（阶段 3.5-A）：谁能看谁的库
 *
 * 为什么另开一张表而不是只在 libraries 上放 owner_user_id：
 * 权限矩阵里「member 对**自己库**可写、对他人库只读」只是第一层，将来必然出现
 * 「把库分享给家里另一个人只读」。owner_user_id 只能表达「谁的」，表达不了「谁能看」。
 * 两者都留：owner_user_id 是归属（删库/审计要它），library_members 是可见范围。
 *
 * 不变式：每行的 owner_user_id 对应的用户在 library_members 里必有一条 role='owner'。
 * 认领（adoptOrphanLibraries）与建库（createLibrary）都成对写，缺一条就会出现
 * 「这个库是我的，但我库里看不到它」。
 */
import { getMetaDb } from '../../db/libraries.js'

export type LibraryRole = 'owner' | 'member'

export interface MemberRow {
  library_id: number
  user_id: number
  role: LibraryRole
  created_at: string
}

/** 某用户在某库的角色；不是成员返回 null（= 无权访问，调用方回 403） */
export function libraryRole(libraryId: number, userId: number): LibraryRole | null {
  const row = getMetaDb()
    .prepare(`SELECT role FROM library_members WHERE library_id = ? AND user_id = ?`)
    .get(libraryId, userId) as { role: LibraryRole } | undefined
  return row?.role ?? null
}

/** 某用户能看到的库 id（含只读的） */
export function listLibraryIdsForUser(userId: number): number[] {
  const rows = getMetaDb()
    .prepare(`SELECT library_id FROM library_members WHERE user_id = ? ORDER BY library_id ASC`)
    .all(userId) as { library_id: number }[]
  return rows.map((r) => r.library_id)
}

export function isMember(libraryId: number, userId: number): boolean {
  return libraryRole(libraryId, userId) !== null
}

/** 加成员（已存在则更新角色）。角色变更不该改 created_at，所以用 UPSERT */
export function addMember(libraryId: number, userId: number, role: LibraryRole = 'member'): void {
  getMetaDb()
    .prepare(
      `INSERT INTO library_members (library_id, user_id, role, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(library_id, user_id) DO UPDATE SET role = excluded.role`,
    )
    .run(libraryId, userId, role, new Date().toISOString())
}

export function removeMember(libraryId: number, userId: number): void {
  getMetaDb()
    .prepare(`DELETE FROM library_members WHERE library_id = ? AND user_id = ?`)
    .run(libraryId, userId)
}

export function listMembers(libraryId: number): MemberRow[] {
  return getMetaDb()
    .prepare(`SELECT * FROM library_members WHERE library_id = ? ORDER BY role = 'owner' DESC, user_id ASC`)
    .all(libraryId) as MemberRow[]
}

/** 该库名在该 owner 名下是否已被占用（每用户之内唯一，见 metaMigrations v2） */
function ownerHasLibraryNamed(ownerUserId: number, name: string, excludeId = 0): number | null {
  const row = getMetaDb()
    .prepare(`SELECT id FROM libraries WHERE owner_user_id = ? AND name = ? AND id <> ? LIMIT 1`)
    .get(ownerUserId, name, excludeId) as { id: number } | undefined
  return row?.id ?? null
}

/**
 * 认领「无主」的库（阶段 3.5-A 归属回填）。
 *
 * 什么时候会有无主库：升级上来的老安装——libraries 表里的行是单用户时代建的，
 * v2 迁移只加了 owner_user_id 列、填 NULL，此时 users 表还是空的，没有「谁」可填。
 * 首个 owner 建出来之后，把这些库一次性划给他，否则用户升级完会看到「库都在，但一个也进不去」。
 *
 * 重名兜底：v1 时代库名是**全局**唯一，所以无主库里不可能重名；但为防手工改库
 * 造出重名，这里仍逐个 UPDATE，撞上 UNIQUE(owner_user_id, name) 就改名「xxx (2)」，
 * 而不是让整批认领失败（失败等于用户升级后看不到任何库）。
 */
export function adoptOrphanLibraries(ownerUserId: number): number {
  const meta = getMetaDb()
  const orphans = meta
    .prepare(`SELECT id, name FROM libraries WHERE owner_user_id IS NULL ORDER BY id ASC`)
    .all() as {
    id: number
    name: string
  }[]
  if (orphans.length === 0) return 0

  const adopt = meta.transaction((rows: { id: number; name: string }[]) => {
    let adopted = 0
    for (const row of rows) {
      let name = row.name
      // 撞唯一索引就换个名字，最多试到 99
      for (let n = 2; ownerHasLibraryNamed(ownerUserId, name, row.id) !== null && n < 100; n++) {
        name = `${row.name} (${n})`
      }
      meta
        .prepare(`UPDATE libraries SET owner_user_id = ?, name = ? WHERE id = ?`)
        .run(ownerUserId, name, row.id)
      addMember(row.id, ownerUserId, 'owner')
      adopted++
    }
    return adopted
  })
  return adopt(orphans)
}
