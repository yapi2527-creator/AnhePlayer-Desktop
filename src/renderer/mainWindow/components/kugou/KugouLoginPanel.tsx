import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { QrCode, Smartphone, RefreshCw, Phone, ShieldCheck, LogIn } from 'lucide-react';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import { createQrSvg, type IKugouQrSvg } from '@infra/kugouAccount/common/qrcode';
import { KugouAccountSelectionError } from '@infra/kugouAccount/common/types';
import kugouConcept from '@infra/kugouAccount/renderer';
import { errorMessage, showKugouApiError } from './errorFeedback';
import './KugouLoginPanel.scss';

interface IKugouLoginPanelProps {
    onSuccess?: () => void;
    compact?: boolean;
}

export function KugouLoginPanel({ onSuccess, compact = false }: IKugouLoginPanelProps) {
    const { t } = useTranslation();
    const fieldId = useId();
    const [method, setMethod] = useState<'qr' | 'sms'>('qr');

    const [qr, setQr] = useState<(IKugouQrSvg & { key: string; url: string }) | null>(null);
    const [qrStatus, setQrStatus] = useState('');
    const [qrError, setQrError] = useState('');
    const [qrLoading, setQrLoading] = useState(false);
    const qrRequestRef = useRef(0);
    const qrAutoLoadedRef = useRef(false);

    const [mobile, setMobile] = useState('');
    const [code, setCode] = useState('');
    const [smsError, setSmsError] = useState('');
    const [smsStatus, setSmsStatus] = useState('');
    const [sending, setSending] = useState(false);
    const [loggingIn, setLoggingIn] = useState(false);
    const [countdown, setCountdown] = useState(0);
    const [choices, setChoices] = useState<Array<{ userId: string; nickname: string }>>([]);

    const loadQr = useCallback(async () => {
        const requestId = ++qrRequestRef.current;
        setQrLoading(true);
        setQrError('');
        setQrStatus(t('kugou.qr_loading'));
        try {
            const result = await kugouConcept.createQrLogin();
            if (requestId !== qrRequestRef.current) return;
            const svg = createQrSvg(result.url);
            const { key, url } = result;
            setQr({ key, url, ...svg });
            setQrStatus(t('kugou.qr_scan_hint'));
        } catch (error) {
            if (requestId !== qrRequestRef.current) return;
            setQr(null);
            setQrError(errorMessage(error, t('kugou.login_failed')));
            setQrStatus('');
            showKugouApiError(error, t('kugou.login_failed'));
        } finally {
            if (requestId === qrRequestRef.current) setQrLoading(false);
        }
    }, [t]);

    useEffect(() => {
        if (method !== 'qr') {
            qrAutoLoadedRef.current = false;
            return;
        }
        if (qrAutoLoadedRef.current || qr || qrLoading) return;
        qrAutoLoadedRef.current = true;
        void loadQr();
    }, [method, qr, qrLoading, loadQr]);

    useEffect(() => {
        if (method !== 'qr' || !qr) return;
        let cancelled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const poll = async () => {
            try {
                const next = await kugouConcept.checkQrLogin(qr.key);
                if (cancelled) return;
                setQrStatus(next.message);
                if (next.status === 4) {
                    setQr(null);
                    setQrStatus(next.message);
                    onSuccess?.();
                    return;
                }
                if (next.status === 0) {
                    setQr(null);
                    setQrStatus(next.message);
                    return;
                }
            } catch (error) {
                if (cancelled) return;
                setQrError(errorMessage(error, t('kugou.login_failed')));
                showKugouApiError(error, t('kugou.login_failed'));
                return;
            }
            if (!cancelled) timer = setTimeout(() => void poll(), 2000);
        };
        timer = setTimeout(() => void poll(), 1500);
        return () => {
            cancelled = true;
            if (timer) clearTimeout(timer);
        };
    }, [method, qr, onSuccess, t]);

    useEffect(() => {
        if (countdown <= 0) return;
        const timer = setInterval(() => {
            setCountdown((value) => (value <= 1 ? 0 : value - 1));
        }, 1000);
        return () => clearInterval(timer);
    }, [countdown]);

    const handleSendCode = useCallback(async () => {
        if (sending || countdown > 0) return;
        if (!/^1\d{10}$/.test(mobile.trim())) {
            setSmsError(t('kugou.sms_invalid_mobile'));
            return;
        }
        setSending(true);
        setSmsError('');
        setSmsStatus('');
        setChoices([]);
        try {
            await kugouConcept.requestSms(mobile.trim());
            setCountdown(60);
            setSmsStatus(t('kugou.sms_code_sent'));
        } catch (error) {
            setSmsError(errorMessage(error, t('kugou.login_failed')));
            showKugouApiError(error, t('kugou.login_failed'));
        } finally {
            setSending(false);
        }
    }, [mobile, sending, countdown, t]);

    const submitSmsLogin = useCallback(
        async (selectedUserId?: string) => {
            if (loggingIn) return;
            if (!/^1\d{10}$/.test(mobile.trim()) || !/^\d{4,8}$/.test(code.trim())) {
                setSmsError(t('kugou.sms_invalid_code'));
                return;
            }
            setLoggingIn(true);
            setSmsError('');
            try {
                await kugouConcept.loginWithSms(mobile.trim(), code.trim(), selectedUserId ?? null);
                setChoices([]);
                setSmsStatus(t('kugou.login_success'));
                setCode('');
                onSuccess?.();
            } catch (error) {
                if (error instanceof KugouAccountSelectionError) {
                    setChoices(error.accounts);
                    setSmsStatus(t('kugou.sms_select_account'));
                } else {
                    setSmsError(errorMessage(error, t('kugou.login_failed')));
                    showKugouApiError(error, t('kugou.login_failed'));
                }
            } finally {
                setLoggingIn(false);
            }
        },
        [loggingIn, mobile, code, onSuccess, t],
    );

    useEffect(() => {
        if (method === 'sms' && qr) {
            qrRequestRef.current++;
            setQr(null);
        }
    }, [method, qr]);

    return (
        <div className={`c-kugou-login${compact ? ' is-compact' : ''}`}>
            <div className="c-kugou-login__tabs" role="tablist">
                <button
                    type="button"
                    role="tab"
                    aria-selected={method === 'qr'}
                    className={`c-kugou-login__tab${method === 'qr' ? ' is-active' : ''}`}
                    onClick={() => setMethod('qr')}
                >
                    <QrCode size={15} />
                    {t('kugou.login_qr')}
                </button>
                <button
                    type="button"
                    role="tab"
                    aria-selected={method === 'sms'}
                    className={`c-kugou-login__tab${method === 'sms' ? ' is-active' : ''}`}
                    onClick={() => setMethod('sms')}
                >
                    <Smartphone size={15} />
                    {t('kugou.login_sms')}
                </button>
            </div>

            {method === 'qr' ? (
                <div className="c-kugou-login__qr">
                    {qr ? (
                        <div className="c-kugou-login__qr-box">
                            <svg
                                viewBox={`0 0 ${qr.size} ${qr.size}`}
                                shapeRendering="crispEdges"
                                role="img"
                                aria-label={t('kugou.login_qr')}
                            >
                                <rect width={qr.size} height={qr.size} fill="#ffffff" />
                                <path d={qr.path} fill="#111111" />
                            </svg>
                            <p className="c-kugou-login__hint">{qrStatus}</p>
                        </div>
                    ) : (
                        <div className="c-kugou-login__qr-placeholder">
                            {qrLoading ? (
                                <span>{t('kugou.qr_loading')}</span>
                            ) : (
                                <>
                                    <p>{qrError || qrStatus || t('kugou.qr_scan_hint')}</p>
                                    <Button
                                        variant="secondary"
                                        size="sm"
                                        icon={<RefreshCw size={14} />}
                                        onClick={() => void loadQr()}
                                    >
                                        {t('kugou.qr_refresh')}
                                    </Button>
                                </>
                            )}
                        </div>
                    )}
                    {qr && (
                        <Button
                            variant="secondary"
                            size="sm"
                            icon={<RefreshCw size={14} />}
                            loading={qrLoading}
                            onClick={() => {
                                setQr(null);
                                setQrError('');
                                void loadQr();
                            }}
                        >
                            {t('kugou.qr_refresh')}
                        </Button>
                    )}
                    <p className="c-kugou-login__note">{t('kugou.qr_note')}</p>
                    {qrError && qr && <p className="c-kugou-login__error">{qrError}</p>}
                </div>
            ) : (
                <div className="c-kugou-login__sms">
                    <div className="c-kugou-login__field">
                        <label className="c-kugou-login__label" htmlFor={`${fieldId}-mobile`}>
                            {t('kugou.sms_mobile_label')}
                        </label>
                        <div className="c-kugou-login__input-shell">
                            <Phone
                                size={16}
                                className="c-kugou-login__input-icon"
                                aria-hidden="true"
                            />
                            <span className="c-kugou-login__prefix">+86</span>
                            <input
                                id={`${fieldId}-mobile`}
                                className="c-kugou-login__input"
                                value={mobile}
                                inputMode="tel"
                                maxLength={11}
                                autoComplete="tel"
                                placeholder={t('kugou.sms_mobile_placeholder')}
                                onChange={(event) => {
                                    setMobile(event.target.value.replace(/\D+/g, ''));
                                    setChoices([]);
                                }}
                            />
                        </div>
                    </div>
                    <div className="c-kugou-login__field">
                        <label className="c-kugou-login__label" htmlFor={`${fieldId}-code`}>
                            {t('kugou.sms_code_label')}
                        </label>
                        <div className="c-kugou-login__input-shell c-kugou-login__input-shell--code">
                            <ShieldCheck
                                size={17}
                                className="c-kugou-login__input-icon"
                                aria-hidden="true"
                            />
                            <input
                                id={`${fieldId}-code`}
                                className="c-kugou-login__input c-kugou-login__input--code"
                                value={code}
                                inputMode="numeric"
                                maxLength={8}
                                autoComplete="one-time-code"
                                placeholder={t('kugou.sms_code_placeholder')}
                                onChange={(event) => {
                                    setCode(event.target.value.replace(/\D+/g, ''));
                                    setChoices([]);
                                }}
                            />
                            <div className="c-kugou-login__send">
                                <Button
                                    variant="secondary"
                                    size="sm"
                                    loading={sending}
                                    disabled={countdown > 0}
                                    onClick={() => void handleSendCode()}
                                >
                                    {countdown > 0
                                        ? t('kugou.sms_resend_countdown', { count: countdown })
                                        : t('kugou.sms_send_code')}
                                </Button>
                            </div>
                        </div>
                    </div>
                    {smsStatus && <p className="c-kugou-login__hint">{smsStatus}</p>}
                    {smsError && <p className="c-kugou-login__error">{smsError}</p>}
                    {choices.length > 0 ? (
                        <div className="c-kugou-login__choices">
                            <p>{t('kugou.sms_select_account')}</p>
                            {choices.map((choice) => (
                                <Button
                                    key={choice.userId}
                                    variant="secondary"
                                    size="sm"
                                    loading={loggingIn}
                                    onClick={() => void submitSmsLogin(choice.userId)}
                                >
                                    {choice.nickname}（{choice.userId}）
                                </Button>
                            ))}
                        </div>
                    ) : (
                        <div className="c-kugou-login__submit">
                            <Button
                                variant="primary"
                                size="md"
                                icon={<LogIn size={16} />}
                                loading={loggingIn}
                                onClick={() => void submitSmsLogin()}
                            >
                                {t('kugou.login_submit')}
                            </Button>
                        </div>
                    )}
                    <p className="c-kugou-login__note">{t('kugou.sms_note')}</p>
                </div>
            )}
        </div>
    );
}

export default KugouLoginPanel;
