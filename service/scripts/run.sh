#!/bin/sh
# Keep the USB/IP server running (restart it if it ever exits). Started by the Wheel Forwarder
# service and at boot by /var/lib/webosbrew/init.d/usbforward. Settings: config.json (the app).
DIR=/home/root/.config/usbforward
while true; do
    python3 $DIR/usbipd.py --config $DIR/config.json >> /tmp/usbipd.log 2>&1 </dev/null
    echo "$(date +%T) usbipd exited ($?); restarting in 5 s" >> /tmp/usbipd.log
    sleep 5
done
