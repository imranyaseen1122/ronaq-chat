#!/usr/bin/env python3
"""Fast automatic sender for queued RONAQ Chat codes + order/result emails.
Claim -> send via Gmail CLI (onlinetest2027.28@gmail.com only) -> mark sent.
Prints counts only. Never prints token, codes, or recipients."""
import json, re, subprocess, sys, urllib.request

BASE = "https://ronaq-deals.vercel.app/api/watch"
ACCOUNT = "d5ebf36beb58411582704a733fb32f2b"  # onlinetest2027.28@gmail.com
CRON = "/home/hatch/workspace/goals/8th-class-four-subject-online-test/crons/hourly/test-result-emails-hourly__interval@1h.md"

def token():
    text = open(CRON).read()
    m = re.search(r"chat-code-emails\?token=([a-f0-9]+)", text)
    return m.group(1) if m else ""

def get(path, tok):
    with urllib.request.urlopen(f"{BASE}/{path}?token={tok}", timeout=15) as r:
        return json.load(r)

def post(path, tok, ids, extra=None):
    body = {"token": tok, "ids": ids}
    if extra: body.update(extra)
    req = urllib.request.Request(f"{BASE}/{path}", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=15) as r:
        return json.load(r)

def send(to, subject, body):
    p = subprocess.run(["/opt/hatch/bin/hatch_gws_cli", "gmail", "+send",
                        "--account", ACCOUNT, "--to", to,
                        "--subject", subject, "--body", body],
                       capture_output=True, text=True, timeout=120)
    return p.returncode == 0, (p.stderr or p.stdout or "")[-200:]

def main():
    tok = token()
    if not tok:
        print(json.dumps({"error": "no token"})); return
    sent = failed = 0
    # 1. RONAQ Chat codes first
    try:
        data = get("chat-code-emails", tok)
    except Exception as e:
        print(json.dumps({"error": f"claim failed: {e}"})); return
    ok_ids, bad_ids = [], []
    for em in data.get("emails", []):
        if em["to_email"].endswith("@example.com"):
            continue
        good, err = send(em["to_email"], em["subject"], em["body"])
        (ok_ids if good else bad_ids).append(em["id"])
        sent += good; failed += (not good)
    if ok_ids: post("chat-code-emails/sent", tok, ok_ids)
    if bad_ids: post("chat-code-emails/failed", tok, bad_ids, {"error": "send failed"})
    # 2. Order emails
    try:
        data = get("order-emails", tok)
        ok_ids = []
        for em in data.get("emails", data.get("pending", [])):
            good, _ = send(em.get("recipient") or em["email"], em["subject"], em["body"])
            if good: ok_ids.append(em["id"]); sent += 1
            else: failed += 1
        if ok_ids: post("order-emails/sent", tok, ok_ids)
    except Exception:
        pass
    # 3. Pacta result emails
    try:
        data = get("test-result-emails", tok)
        ok_ids = []
        for em in data.get("pending", []):
            body = (f"السلام علیکم {em['name']}!\n\nمبارک ہو، آپ کا ٹیسٹ چیک ہو گیا ہے۔\n"
                    f"کلاس: {em['class']}\nمضمون: {em['subject']}\nباب: {em['chapter']}\n"
                    f"نمبر: {em['score']}/{em['total']}\n\nhttps://online-test-pacta.vercel.app/")
            good, _ = send(em["email"], "Pacta test 2027 — آپ کا رزلٹ", body)
            if good: ok_ids.append(em["id"]); sent += 1
            else: failed += 1
        if ok_ids: post("test-result-emails/sent", tok, ok_ids)
    except Exception:
        pass
    print(json.dumps({"sent": sent, "failed": failed}))

if __name__ == "__main__":
    main()
