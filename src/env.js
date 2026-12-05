import { defineEnvVars } from '@sveltejs/kit/env'

export const variables = defineEnvVars({
	ALLOWED_ORIGINS: { schema: (value) => value },
	ORIGIN: { schema: (value) => value },
	WS_ALLOW_ORIGINLESS: { schema: (value) => value },
	ADMIN_TOKEN: { schema: (value) => value },
	DATABASE_CONNECT_TIMEOUT_MS: { schema: (value) => value },
	DATABASE_POOL_MAX: { schema: (value) => value },
	DATABASE_URL: { schema: (value) => value },
	DEMO_PRIVACY_SECRET: { schema: (value) => value },
	DEMO_PURGE_INTERVAL_MIN: { schema: (value) => value },
	DEMO_UPLOAD_PURGE_INTERVAL_MIN: { schema: (value) => value },
	REDIS_URL: { schema: (value) => value },
	ROOMS_CODE_SECRET: { schema: (value) => value }
})
