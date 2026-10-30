#!/bin/sh
# Delay traffic from one bed container toward another (default: leaf -> hub), no image or compose change:
# a throwaway nicolaka/netshoot sidecar joins the source container's network namespace with NET_ADMIN.
#   netem-link.sh on <ms> [src_container] [dst_container] [rate]   e.g. netem-link.sh on 400
#     rate (optional, tc netem syntax, e.g. 16kbit) also caps that direction's throughput, which spreads
#     one burst over seconds (a link's net.burst stays open that long on the receiver)
#   netem-link.sh off [src_container]
#   netem-link.sh show [src_container]
# Only packets to the dst container's IP are delayed (prio qdisc band 3 + u32 dst filter), so test clients are not.
set -e
cmd=$1; shift || true
case "$cmd" in
  on)  ms=${1:?ms}; src=${2:-nefarious2}; dst=${3:-nefarious}; rate=${4:-} ;;
  off|show) src=${1:-nefarious2} ;;
  *) echo "usage: $0 on <ms> [src] [dst] [rate] | off [src] | show [src]"; exit 2 ;;
esac
run() { docker run --rm --network "container:$src" --cap-add NET_ADMIN nicolaka/netshoot sh -c "$1"; }
case "$cmd" in
  on)
    dip=$(docker inspect "$dst" --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}')
    run "tc qdisc del dev eth0 root 2>/dev/null || true; tc qdisc add dev eth0 root handle 1: prio && tc qdisc add dev eth0 parent 1:3 handle 30: netem delay ${ms}ms${rate:+ rate $rate} && tc filter add dev eth0 protocol ip parent 1:0 prio 3 u32 match ip dst ${dip}/32 flowid 1:3"
    echo "netem: $src -> $dst ($dip) delayed ${ms}ms${rate:+, rate $rate}" ;;
  off)  run "tc qdisc del dev eth0 root 2>/dev/null || true"; echo "netem: $src cleared" ;;
  show) run "tc qdisc show dev eth0; tc filter show dev eth0" ;;
esac
