#!/bin/bash

# Shared bounded readiness wait for deploy.sh and reset-all.sh. The caller may
# set APP_IMAGE so Compose resolves the same immutable image used for rollout.
# Arguments after timeout and replica count select the health check Compose files.
wait_for_app_health() {
	local timeout_seconds=${1:-180}
	local expected_replicas=${2:-1}
	local compose_options=("${@:3}")
	local deadline=$((SECONDS + timeout_seconds))
	local ids id running health all_healthy

	while [ "$SECONDS" -lt "$deadline" ]; do
		mapfile -t ids < <(docker compose "${compose_options[@]}" ps -a -q app)
		all_healthy=1

		if [ "${#ids[@]}" -lt "$expected_replicas" ]; then
			all_healthy=0
		else
			for id in "${ids[@]}"; do
				running=$(docker inspect --format '{{.State.Running}}' "$id" 2>/dev/null || true)
				health=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}missing{{end}}' "$id" 2>/dev/null || true)
				if [ "$running" != "true" ] || [ "$health" != "healthy" ]; then
					all_healthy=0
					break
				fi
			done
		fi

		if [ "$all_healthy" -eq 1 ]; then
			return 0
		fi

		sleep 2
	done

	echo "ERROR: expected $expected_replicas healthy app replica(s) within ${timeout_seconds}s." >&2
	docker compose "${compose_options[@]}" ps app >&2 || true
	return 1
}

wait_for_app_running() {
	local timeout_seconds=${1:-180}
	local expected_replicas=${2:-1}
	local deadline=$((SECONDS + timeout_seconds))
	local ids id running all_running

	while [ "$SECONDS" -lt "$deadline" ]; do
		mapfile -t ids < <(docker compose -f docker-compose.yml -f docker-compose.rollback.yml ps -a -q app)
		all_running=1
		if [ "${#ids[@]}" -ne "$expected_replicas" ]; then
			all_running=0
		else
			for id in "${ids[@]}"; do
				running=$(docker inspect --format '{{.State.Running}}' "$id" 2>/dev/null || true)
				if [ "$running" != "true" ]; then
					all_running=0
					break
				fi
			done
		fi
		[ "$all_running" -eq 0 ] || return 0
		sleep 2
	done

	echo "ERROR: expected $expected_replicas running rollback replica(s) within ${timeout_seconds}s." >&2
	return 1
}

# A restart should bring back the same containers and images. A deployment
# deliberately replaces them, so capture a new baseline after each rollout.
maintenance_inventory() {
	local mode=$1 service expected ids id state timeout deadline image app_image=
	local -a containers
	for service in app postgres redis certbot; do
		expected=1
		timeout=120
		if [ "$service" = app ]; then
			expected=$MAINT_EXPECTED_REPLICAS
			timeout=180
		fi
		ids=$(docker compose -f docker-compose.yml ps -a -q "$service")
		mapfile -t containers <<< "$ids"
		if [ -z "$ids" ] || [ "${#containers[@]}" -ne "$expected" ]; then
			echo "ERROR: expected $expected $service container(s)." >&2
			return 1
		fi
		deadline=$((SECONDS + timeout))
		for id in "${containers[@]}"; do
			if [ "$service" = certbot ]; then
				test "$(docker inspect --format '{{.State.Running}}' "$id")" = true
			else
				while :; do
					state=$(docker inspect --format '{{.State.Running}} {{with index .State "Health"}}{{.Status}}{{else}}none{{end}}' "$id")
					if [[ "$state" == *" none" ]]; then
						echo "ERROR: $service has no healthcheck. Recover from any rollback before maintenance." >&2
						return 1
					fi
					if [ "$state" = 'true healthy' ]; then break; fi
					if [ "$mode" = baseline ] || [ "$SECONDS" -ge "$deadline" ]; then
						echo "ERROR: $service is not running and healthy ($state)." >&2
						return 1
					fi
					sleep 2
				done
			fi
			image=$(docker inspect --format '{{.Image}}' "$id")
			if [ "$service" = app ]; then
				app_image=${app_image:-$image}
				if [ "$app_image" != "$image" ]; then
					echo 'ERROR: app replicas use different images.' >&2
					return 1
				fi
			fi
			printf '%s %s\n' "$id" "$image"
		done
	done
}

maintenance_check() {
	local mode=${1:-} failed deadline
	: "${MAINT_RECORD_DIR:?set the private baseline directory}"
	[[ "$MAINT_RECORD_DIR" == /* ]]
	case "$mode" in
		baseline)
			: "${MAINT_EXPECTED_REPLICAS:?set the healthy app replica count}"
			: "${MAINT_EXPECTED_KERNEL:?set the planned next kernel}"
			test ! -e "$MAINT_RECORD_DIR"
			test -f "/boot/vmlinuz-$MAINT_EXPECTED_KERNEL"
			test -f "/boot/initrd.img-$MAINT_EXPECTED_KERNEL"
			systemctl is-active --quiet docker
			;;
		postflight)
			: "${MAINT_BASE_URL:?set the public HTTPS origin}"
			[[ "$MAINT_BASE_URL" == https://* ]]
			test "$(uname -r)" = "$(cat "$MAINT_RECORD_DIR/kernel")"
			test "$(git rev-parse HEAD)" = "$(cat "$MAINT_RECORD_DIR/source")"
			MAINT_EXPECTED_REPLICAS=$(cat "$MAINT_RECORD_DIR/replicas")
			deadline=$((SECONDS + 120))
			until systemctl is-active --quiet docker; do
				test "$SECONDS" -lt "$deadline"
				sleep 2
			done
			journalctl -b -p err --no-pager
			test ! -e /var/run/reboot-required
			;;
		*) echo 'usage: bash scripts/compose-health.sh baseline|postflight' >&2; return 64;;
	esac
	[[ "$MAINT_EXPECTED_REPLICAS" =~ ^[1-9][0-9]*$ ]]
	systemctl is-enabled --quiet docker
	systemctl is-enabled --quiet demo-access-firewall.service
	systemctl is-active --quiet demo-access-firewall.service
	iptables -C INPUT -j DEMO-INPUT
	iptables -C DOCKER-USER -j DEMO-FORWARD
	ip6tables -C INPUT -j DEMO-INPUT
	ip6tables -C DOCKER-USER -j DEMO-FORWARD
	failed=$(systemctl --failed --no-legend --plain)
	test -z "$failed"

	if [ "$mode" = baseline ]; then
		mkdir -m 700 -- "$MAINT_RECORD_DIR"
		git rev-parse HEAD > "$MAINT_RECORD_DIR/source"
		printf '%s\n' "$MAINT_EXPECTED_KERNEL" > "$MAINT_RECORD_DIR/kernel"
		printf '%s\n' "$MAINT_EXPECTED_REPLICAS" > "$MAINT_RECORD_DIR/replicas"
		maintenance_inventory baseline > "$MAINT_RECORD_DIR/containers"
		sort "$MAINT_RECORD_DIR/containers" > "$MAINT_RECORD_DIR/images"
	else
		maintenance_inventory postflight > "$MAINT_RECORD_DIR/containers"
		sort "$MAINT_RECORD_DIR/containers" > "$MAINT_RECORD_DIR/images-after"
		cmp "$MAINT_RECORD_DIR/images" "$MAINT_RECORD_DIR/images-after"
		failed=$(systemctl --failed --no-legend --plain)
		test -z "$failed"
		curl --fail --silent --show-error --max-time 10 "$MAINT_BASE_URL/healthz"
		curl --fail --silent --show-error --max-time 10 "$MAINT_BASE_URL/readyz"
	fi
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
	set -euo pipefail
	umask 077
	maintenance_check "$@"
fi
