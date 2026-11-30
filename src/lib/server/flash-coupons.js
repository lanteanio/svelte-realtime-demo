export const HOLDERS_KEY = 'demos:flash:coupons:holders'

export function forgetCouponHolder(client, userId) {
	return client.srem(HOLDERS_KEY, userId)
}
