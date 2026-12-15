import { config } from '../config.js'
import { bootstrapSuper } from '../core/registry/bootstrap.js'
import { createUser, type UserRow } from '../core/registry/users.js'

export const TEST_ADMIN_PASSWORD = 'test-admin-password'

export function bootstrapTestSuper(): UserRow {
  const { superUser } = bootstrapSuper()
  if (superUser) return superUser
  return createUser({
    username: config.initialAdmin.username,
    nickname: config.initialAdmin.nickname,
    password: TEST_ADMIN_PASSWORD,
    isSuper: true,
  })
}
