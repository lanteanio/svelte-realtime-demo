// Pin the image indexes so Docker selects the native build on each test host.
export const postgresImage = process.env.TEST_POSTGRES_IMAGE
	|| 'postgres:17-alpine@sha256:979c4379dd698aba0b890599a6104e082035f98ef31d9b9291ec22f2b13059ca'
export const redisImage = process.env.TEST_REDIS_IMAGE
	|| 'redis:7-alpine@sha256:6ab0b6e7381779332f97b8ca76193e45b0756f38d4c0dcda72dbb3c32061ab99'
