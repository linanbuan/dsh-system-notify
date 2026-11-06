#!/usr/bin/env python3
r"""导出 Windows 通知平台数据库里属于指定 AUMID 的通知记录。

用途：给 native-sink 的通知做“平台侧”证据 —— 即使横幅被勿扰/全屏静音规则抑制，
Windows 自己也会把通知写入 %LOCALAPPDATA%\Microsoft\Windows\Notifications\wpndatabase.db。

只用 Python 标准库（sqlite3 + shutil），不需要额外安装依赖。

用法：
    python export-notification-db.py --aumid DeepSeek.DSH.SystemNotification --out evidence/notification-db.json
"""
from __future__ import annotations

import argparse
import base64
import datetime
import json
import os
import shutil
import sqlite3
import sys
import tempfile


def decode_payload(raw):
    if raw is None:
        return None
    if isinstance(raw, str):
        try:
            raw = base64.b64decode(raw, validate=True)
        except Exception:
            return raw
    if not isinstance(raw, (bytes, bytearray)):
        return str(raw)
    data = bytes(raw)
    if len(data) > 1 and data[1] == 0:
        try:
            return data.decode("utf-16-le", "replace")
        except Exception:
            pass
    try:
        return data.decode("utf-8", "replace")
    except Exception:
        return data.hex()


def filetime_to_iso(value):
    if not value:
        return None
    try:
        return (datetime.datetime(1601, 1, 1) + datetime.timedelta(microseconds=int(value) // 10)).isoformat() + "Z"
    except Exception:
        return value


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--aumid", default="DeepSeek.DSH.SystemNotification")
    parser.add_argument("--out", default=None)
    parser.add_argument("--limit", type=int, default=20)
    args = parser.parse_args()

    source_dir = os.path.join(os.environ["LOCALAPPDATA"], "Microsoft", "Windows", "Notifications")
    if not os.path.isdir(source_dir):
        print("找不到 Windows 通知数据库目录: " + source_dir, file=sys.stderr)
        return 2

    staging = tempfile.mkdtemp(prefix="dsh-wpn-")
    for name in ("wpndatabase.db", "wpndatabase.db-wal", "wpndatabase.db-shm"):
        path = os.path.join(source_dir, name)
        if os.path.exists(path):
            shutil.copy2(path, os.path.join(staging, name))

    connection = sqlite3.connect(os.path.join(staging, "wpndatabase.db"))
    cursor = connection.cursor()

    cursor.execute(
        "SELECT RecordId, PrimaryId, HandlerType, CreatedTime FROM NotificationHandler WHERE PrimaryId = ?",
        (args.aumid,),
    )
    handlers = cursor.fetchall()
    record_ids = [row[0] for row in handlers]

    notifications = []
    settings = {}
    for record_id in record_ids:
        cursor.execute(
            'SELECT "Order", Id, Tag, "Group", ArrivalTime, ExpiryTime, Type, Payload '
            'FROM Notification WHERE HandlerId = ? ORDER BY "Order" DESC LIMIT ?',
            (record_id, args.limit),
        )
        for order, notification_id, tag, group, arrival, expiry, kind, payload in cursor.fetchall():
            notifications.append(
                {
                    "order": order,
                    "id": notification_id,
                    "tag": tag,
                    "group": group,
                    "type": kind,
                    "arrivalTimeUtc": filetime_to_iso(arrival),
                    "expiryTimeUtc": filetime_to_iso(expiry),
                    "payload": decode_payload(payload),
                }
            )

        cursor.execute("SELECT SettingKey, Value FROM HandlerSettings WHERE HandlerId = ?", (record_id,))
        for key, value in cursor.fetchall():
            settings[key] = value

    document = {
        "source": os.path.join(source_dir, "wpndatabase.db"),
        "aumid": args.aumid,
        "handlers": [
            {
                "recordId": row[0],
                "primaryId": row[1],
                "handlerType": row[2],
                "createdTime": str(row[3]),
            }
            for row in handlers
        ],
        "handlerSettings": settings,
        "notificationCount": len(notifications),
        "notifications": notifications,
    }

    text = json.dumps(document, ensure_ascii=False, indent=2)
    if args.out:
        os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
        with open(args.out, "w", encoding="utf-8") as handle:
            handle.write(text + "\n")
        print("wrote " + args.out)
    else:
        print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
