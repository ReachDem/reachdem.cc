import { getCloudflareContext } from '@opennextjs/cloudflare'
import type { postgresAdapter } from '@payloadcms/db-postgres'
import pg from 'pg'

type AdapterArgs = Parameters<typeof postgresAdapter>[0]

/**
 * La connexion Postgres de Payload, selon l'environnement.
 *
 * - **Worker Cloudflare** : la chaîne vient du binding Hyperdrive.
 * - **Node (build, CLI Payload, scripts, dev local)** : `DATABASE_URI` ou
 *   `DATABASE_URL`, avec le pool `pg` habituel.
 *
 * Résolue **synchronement** parce que le CLI Payload compile la config en CJS,
 * sans top-level await. OpenNext pose le contexte Cloudflare avant de charger
 * l'application, donc la forme synchrone de `getCloudflareContext` suffit.
 */
function workerContext() {
  try {
    const { env, ctx } = getCloudflareContext()
    return { env: env as { HYPERDRIVE?: { connectionString?: string } }, ctx }
  } catch {
    // Hors Workers, il n'y a pas de contexte Cloudflare : on lit l'environnement.
    return null
  }
}

/**
 * Un vrai pool par requête, derrière l'unique pool que Payload garde en mémoire.
 *
 * `workerd` interdit à une requête d'utiliser une connexion ouverte par une
 * autre. Avec un pool partagé, même en `maxUses: 1`, les requêtes simultanées
 * attendent un client rendu par une autre requête, ne se réveillent jamais, et
 * tout le site finit en 500. Hyperdrive garde les vraies connexions à la base.
 */
class RequestScopedPool extends pg.Pool {
  private readonly poolOptions: pg.PoolConfig
  private readonly pools = new WeakMap<object, pg.Pool>()

  constructor(options: pg.PoolConfig) {
    super(options)
    this.poolOptions = options

    // Déléguées telles quelles : `pg` accepte des promesses comme des callbacks.
    this.connect = ((...args: Parameters<pg.Pool['connect']>) =>
      this.current().connect(...args)) as pg.Pool['connect']
    this.query = ((...args: Parameters<pg.Pool['query']>) =>
      this.current().query(...args)) as pg.Pool['query']
  }

  private current(): pg.Pool {
    const { ctx } = getCloudflareContext()
    let pool = this.pools.get(ctx)
    if (!pool) {
      pool = new pg.Pool(this.poolOptions)
      // La fin de la requête coupe ses connexions inactives. Sans écouteur, `pg`
      // en ferait une exception non gérée.
      pool.on('error', () => {})
      this.pools.set(ctx, pool)
    }
    return pool
  }
}

// Drizzle reconnaît un pool au nom de sa classe pour ouvrir ses transactions sur
// un client dédié ; la minification de Next renommerait la classe.
Object.defineProperty(RequestScopedPool, 'name', { value: 'RequestScopedPool' })

export function resolvePostgres(): AdapterArgs {
  const connectionString = workerContext()?.env.HYPERDRIVE?.connectionString

  if (connectionString) {
    return {
      // Payload embarque sa propre version des types de `pg`, d’où la conversion.
      pg: { ...pg, Pool: RequestScopedPool } as unknown as AdapterArgs['pg'],
      // Un Worker n'a droit qu'à six connexions simultanées par requête.
      pool: { connectionString, max: 5 },
    }
  }

  return {
    pool: { connectionString: process.env.DATABASE_URI || process.env.DATABASE_URL || '' },
  }
}
