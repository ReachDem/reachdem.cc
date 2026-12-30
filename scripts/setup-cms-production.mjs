/**
 * Crée la production du CMS, une étape à la fois :
 *
 *   node scripts/setup-cms-production.mjs base <fichier .env qui contient DATABASE_URL_PRODUCTION>
 *   node scripts/setup-cms-production.mjs hyperdrive
 *   node scripts/setup-cms-production.mjs secret
 *
 * Les mots de passe sont générés ici, jamais affichés, et gardés dans
 * `.env.cms-production` (ignoré par git).
 */
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { parseEnv } from 'node:util'

import pg from 'pg'

const NAME = 'reachdem_cms'
const SECRETS_FILE = '.env.cms-production'
const ID_PLACEHOLDER = 'REMPLACER_PAR_ID_HYPERDRIVE_LANDING'
// Certificat racine de Cloud SQL, déjà envoyé à Cloudflare pour les autres Workers.
const CA_CERTIFICATE_ID = '8b6aff8f-ba0a-4186-8eba-c257a0ce630c'
const CLOUDFLARE_ACCOUNT_ID = '76b1a7d0081890ccba80ea74cf5a9889'

function fail(message) {
  console.error(`Arrêt : ${message}`)
  process.exit(1)
}

function readSecrets() {
  if (!existsSync(SECRETS_FILE)) fail(`${SECRETS_FILE} est absent, lance d'abord l'étape « base ».`)
  return parseEnv(readFileSync(SECRETS_FILE, 'utf8'))
}

function wrangler(args, input) {
  const result = spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', ...args], {
    encoding: 'utf8',
    env: { ...process.env, CLOUDFLARE_ACCOUNT_ID, NO_COLOR: '1' },
    input: input ?? '',
  })
  const output = `${result.stdout}${result.stderr}`
  if (result.status !== 0) fail(`wrangler a échoué.\n${output}`)
  return output
}

async function createDatabase(envFile) {
  if (existsSync(SECRETS_FILE)) fail(`${SECRETS_FILE} existe déjà, l'étape « base » a déjà été lancée.`)
  if (!envFile) fail('indique le fichier .env qui contient DATABASE_URL_PRODUCTION.')

  const adminUrl = parseEnv(readFileSync(envFile, 'utf8')).DATABASE_URL_PRODUCTION
  if (!adminUrl) fail(`DATABASE_URL_PRODUCTION est absent de ${envFile}.`)

  const url = new URL(adminUrl)
  const local = ['localhost', '127.0.0.1'].includes(url.hostname)
  url.search = ''
  const client = new pg.Client({
    connectionString: url.toString(),
    // Chiffré, sans vérifier le certificat : Cloud SQL signe avec sa propre autorité.
    ssl: local ? false : { rejectUnauthorized: false },
  })
  await client.connect()

  try {
    const { rows } = await client.query(
      `select exists(select from pg_roles where rolname = $1) as role,
              exists(select from pg_database where datname = $1) as database,
              (select rolcreaterole and rolcreatedb from pg_roles where rolname = current_user) as allowed`,
      [NAME],
    )
    if (rows[0].role || rows[0].database) fail(`l'utilisateur ou la base ${NAME} existe déjà.`)
    if (!rows[0].allowed) fail('cet utilisateur Postgres ne peut pas créer de rôle ou de base.')

    const password = randomBytes(24).toString('hex')
    const cms = new URL(url)
    cms.username = NAME
    cms.password = password
    cms.pathname = `/${NAME}`
    if (!local) cms.search = '?sslmode=no-verify'
    // Écrit avant la création : un échec ensuite ne perd pas le mot de passe.
    writeFileSync(
      SECRETS_FILE,
      `DATABASE_URI=${cms}\nPAYLOAD_SECRET=${randomBytes(32).toString('hex')}\n`,
      { mode: 0o600 },
    )

    await client.query(`create role ${NAME} login password '${password}'`)
    await client.query(`grant ${NAME} to current_user`)
    await client.query(`create database ${NAME} owner ${NAME}`)
  } finally {
    await client.end()
  }
  console.log(`Base et utilisateur ${NAME} créés. Accès gardés dans ${SECRETS_FILE}.`)
}

function createHyperdrive() {
  const config = readFileSync('wrangler.jsonc', 'utf8')
  if (!config.includes(ID_PLACEHOLDER)) fail("wrangler.jsonc a déjà un identifiant Hyperdrive pour la landing.")

  const url = new URL(readSecrets().DATABASE_URI)
  const output = wrangler([
    'hyperdrive', 'create', 'reachdem-cms-landing',
    '--host', url.hostname,
    '--port', url.port || '5432',
    '--database', NAME,
    '--user', NAME,
    '--password', url.password,
    '--ca-certificate-id', CA_CERTIFICATE_ID,
    '--sslmode', 'verify-ca',
    // Sans cache, un texte publié s'affiche tout de suite.
    '--caching-disabled',
    '--origin-connection-limit', '5',
  ])
  const id = output.match(/config: ([0-9a-f]{32})/)?.[1]
  if (!id) fail(`identifiant introuvable dans la réponse de wrangler.\n${output}`)

  writeFileSync('wrangler.jsonc', config.replace(ID_PLACEHOLDER, id))
  console.log(`Hyperdrive créé (${id}) et inscrit dans wrangler.jsonc.`)
}

function sendSecret() {
  const { PAYLOAD_SECRET } = readSecrets()
  wrangler(['secret', 'put', 'PAYLOAD_SECRET', '--env', 'landing'], PAYLOAD_SECRET)
  console.log('PAYLOAD_SECRET envoyé au Worker reachdem-cc-landing.')
}

const [step, envFile] = process.argv.slice(2)
if (step === 'base') await createDatabase(envFile)
else if (step === 'hyperdrive') createHyperdrive()
else if (step === 'secret') sendSecret()
else fail('étape attendue : base, hyperdrive ou secret.')
