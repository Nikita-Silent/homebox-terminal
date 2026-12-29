// MCP tokens of the terminal's employees. In the container:
//   docker compose exec terminal node mcp-token.mjs issue [--transfer] '<сотрудник>' '<название>' | list | revoke <id>
// stdout of `issue` is the token alone; everything else goes to stderr.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const DAY_MS = 86_400_000
const UUID = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/

function fail(message) {
  console.error(message)
  process.exit(1)
}

// Busy for too long, made by an older version, not a database: one line, no stack trace.
process.on('uncaughtException', error => fail(`База терминала занята или не подходит (${error.message}). Запустите терминал этой версии и повторите.`))

const path = process.env.NUXT_JOURNAL_PATH
if (!path || !existsSync(path)) fail('База терминала не найдена: проверьте NUXT_JOURNAL_PATH')
const db = new DatabaseSync(path, { timeout: 5000 })

const [command, ...args] = process.argv.slice(2)

// Without the flag the token only reads.
const transfer = command === 'issue' && args.includes('--transfer')
if (transfer) args.splice(args.indexOf('--transfer'), 1)

if (command === 'issue' && args.length === 2 && args[1].trim()) {
  const [employee, name] = args
  const id = randomUUID()
  const token = `hbtm_${randomBytes(32).toString('base64url')}`
  const now = Date.now()
  const expiresAt = new Date(now + 90 * DAY_MS).toISOString()
  // One statement: an employee disabled at the same moment is not left with a token.
  const { changes } = db.prepare(`INSERT INTO api_tokens (id, user_id, name, token_hash, scope, created_at, expires_at)
    SELECT ?, id, ?, ?, ?, ?, ? FROM users WHERE name = ? AND active = 1`)
    .run(id, name.trim(), createHash('sha256').update(token).digest('hex'), transfer ? 'transfer' : 'read', new Date(now).toISOString(), expiresAt, employee)
  if (!changes) fail(`Нет работающего сотрудника «${employee}». Имя — точно как на странице «Сотрудники».`)
  console.error(`Токен ${id} для «${employee}», ${transfer ? 'чтение и перемещение' : 'только чтение'}, до ${expiresAt.slice(0, 10)}`)
  console.log(token)
}
else if (command === 'list' && !args.length) {
  const tokens = db.prepare(`SELECT t.id, u.name AS employee, t.name, t.scope, t.expires_at FROM api_tokens t
    JOIN users u ON u.id = t.user_id ORDER BY t.expires_at`).all()
  for (const t of tokens) console.log([t.id, t.employee, t.name, t.scope, t.expires_at.slice(0, 10)].join('\t'))
  if (!tokens.length) console.error('Токенов нет')
}
else if (command === 'revoke' && args.length === 1) {
  // The argument is not echoed: it may be the token itself, pasted by mistake.
  if (!UUID.test(args[0]) || !db.prepare('DELETE FROM api_tokens WHERE id = ?').run(args[0]).changes) {
    fail('Такого токена нет. Нужен id из команды list, не сам токен.')
  }
  console.error(`Токен ${args[0]} отозван`)
}
else {
  fail('Команды: issue [--transfer] \'<сотрудник>\' \'<название>\' | list | revoke <id>')
}
