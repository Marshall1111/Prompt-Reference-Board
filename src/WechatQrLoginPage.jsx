import React, { useEffect, useMemo, useState } from "react";
import { CheckCircle2, LoaderCircle, ShieldCheck } from "lucide-react";

const WECHAT_BROWSER_PATTERN = /MicroMessenger/i;

function isWechatBrowser() {
  return WECHAT_BROWSER_PATTERN.test(window.navigator.userAgent || "");
}

async function readJson(response) {
  return response.json().catch(() => ({}));
}

export default function WechatQrLoginPage() {
  const token = useMemo(() => {
    const params = new URLSearchParams(window.location.search);
    return String(params.get("token") || "").trim();
  }, []);
  const inWechat = useMemo(() => isWechatBrowser(), []);
  const [status, setStatus] = useState("loading");
  const [account, setAccount] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    async function load() {
      if (!token) {
        if (!active) return;
        setStatus("error");
        setError("登录二维码参数无效，请在电脑上刷新二维码后重新扫描。");
        return;
      }
      if (!inWechat) {
        if (!active) return;
        setStatus("error");
        setError("请使用手机微信扫一扫打开本页面，不要直接复制到其他浏览器打开。");
        return;
      }
      try {
        const scanResponse = await fetch("/api/auth/qr-login/scan", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token })
        });
        const scanPayload = await readJson(scanResponse);
        if (!scanResponse.ok) {
          throw new Error(scanPayload.message || "二维码已失效，请在电脑上刷新后重试。");
        }
        if (!active) return;
        if (scanPayload.status === "confirmed") {
          setStatus("confirmed");
          return;
        }
        const meResponse = await fetch("/api/auth/me", { cache: "no-store" });
        const mePayload = await readJson(meResponse);
        if (!active) return;
        if (meResponse.ok && mePayload.authenticated) {
          setAccount(mePayload.account || null);
          setStatus("confirm");
        } else {
          setStatus("need_login");
        }
      } catch (nextError) {
        if (!active) return;
        setStatus("error");
        setError(nextError.message || "二维码校验失败，请在电脑上刷新后重试。");
      }
    }
    load();
    return () => {
      active = false;
    };
  }, [inWechat, token]);

  function startWechatAuth() {
    const returnTo = `/qr-login?token=${encodeURIComponent(token)}`;
    window.location.assign(`/api/auth/wechat/authorize?returnTo=${encodeURIComponent(returnTo)}`);
  }

  async function confirmLogin() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/auth/qr-login/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token })
      });
      const payload = await readJson(response);
      if (!response.ok) throw new Error(payload.message || "确认登录失败，请重试。");
      setStatus("confirmed");
    } catch (nextError) {
      setError(nextError.message || "确认登录失败，请重试。");
    } finally {
      setBusy(false);
    }
  }

  const accountName = account?.username || account?.wechatNickname || account?.email || "当前账号";
  const avatarUrl = account?.wechatAvatarUrl || "";

  return (
    <main className="wechat-qr-login-page">
      <section className="wechat-qr-login-card">
        <p className="wechat-qr-login-kicker">微信扫码登录</p>
        <h1>确认登录电脑端</h1>
        {status === "loading" ? (
          <div className="wechat-qr-login-state">
            <LoaderCircle className="spin" size={28} />
            <p>正在校验登录二维码…</p>
          </div>
        ) : null}
        {status === "need_login" ? (
          <div className="wechat-qr-login-state">
            <p>请先使用当前微信完成授权登录，随后回到本页确认登录。</p>
            <button className="wechat-qr-login-primary" onClick={startWechatAuth} type="button">
              微信授权并继续
            </button>
            <p className="wechat-qr-login-hint">授权完成后会自动回到确认页。</p>
          </div>
        ) : null}
        {status === "confirm" ? (
          <div className="wechat-qr-login-state">
            <p>确认后将使用以下账号登录电脑端：</p>
            <div className="wechat-qr-login-account">
              {avatarUrl ? <img alt="" src={avatarUrl} /> : <span>{accountName.slice(0, 1)}</span>}
              <div>
                <strong>{accountName}</strong>
                {account?.email ? <small>{account.email}</small> : null}
              </div>
            </div>
            {error ? <p className="wechat-qr-login-error" role="alert">{error}</p> : null}
            <button className="wechat-qr-login-primary" disabled={busy} onClick={confirmLogin} type="button">
              {busy ? (
                <>
                  <LoaderCircle className="spin" size={18} />
                  正在确认…
                </>
              ) : (
                "确认登录"
              )}
            </button>
            <p className="wechat-qr-login-hint">如不是你的账号，请在电脑上刷新二维码后重新扫码。</p>
          </div>
        ) : null}
        {status === "confirmed" ? (
          <div className="wechat-qr-login-state wechat-qr-login-success">
            <CheckCircle2 size={38} />
            <h2>已确认登录</h2>
            <p>请回到电脑端继续操作。</p>
          </div>
        ) : null}
        {status === "error" ? (
          <div className="wechat-qr-login-state">
            <ShieldCheck size={34} />
            <p className="wechat-qr-login-error" role="alert">{error}</p>
            <a className="wechat-qr-login-secondary" href="/">返回首页</a>
          </div>
        ) : null}
      </section>
    </main>
  );
}
