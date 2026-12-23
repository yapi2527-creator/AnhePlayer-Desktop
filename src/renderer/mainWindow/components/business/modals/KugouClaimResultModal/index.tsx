import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
    AlertCircle,
    CheckCircle2,
    Clock3,
    Gift,
    Info,
    LogIn,
    RefreshCw,
    User,
} from 'lucide-react';
import Modal from '@renderer/mainWindow/components/ui/Modal';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import { KugouLoginPanel } from '@renderer/mainWindow/components/kugou/KugouLoginPanel';
import { showKugouApiError } from '@renderer/mainWindow/components/kugou/errorFeedback';
import kugouConcept, { useKugouAccountState } from '@infra/kugouAccount/renderer';
import type { KugouClaimStatus, KugouClaimTrigger } from '@infra/kugouAccount/common/types';
import './index.scss';

export interface KugouClaimResultModalProps {
    close: () => void;
}

type ClaimTone = 'success' | 'info' | 'warning' | 'danger';

function toneOf(status: KugouClaimStatus): ClaimTone {
    if (status === 'CLAIMED' || status === 'ALREADY_CLAIMED') return 'success';
    if (status === 'ERROR' || status === 'NEED_LOGIN') return 'danger';
    if (status === 'NEED_OFFICIAL_APP' || status === 'INELIGIBLE') return 'warning';
    return 'info';
}

function formatTimestamp(value: number | null, fallback: string): string {
    if (!value) return fallback;
    try {
        return new Intl.DateTimeFormat('zh-CN', {
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false,
        }).format(new Date(value));
    } catch {
        return fallback;
    }
}

function triggerLabelKey(trigger: KugouClaimTrigger | null): string {
    if (trigger === 'auto') return 'kugou.claim_trigger_auto';
    if (trigger === 'manual') return 'kugou.claim_trigger_manual';
    if (trigger === 'check') return 'kugou.claim_trigger_check';
    return 'kugou.claim_trigger_none';
}

export default function KugouClaimResultModal({ close }: KugouClaimResultModalProps) {
    const { t } = useTranslation();
    const state = useKugouAccountState();
    const [busy, setBusy] = useState<'check' | 'claim' | null>(null);
    const [showLogin, setShowLogin] = useState(false);

    const loggedIn = state.status === 'SIGNED_IN';
    const needLogin = !loggedIn || state.claimStatus === 'NEED_LOGIN';

    useEffect(() => {
        if (loggedIn) setShowLogin(false);
    }, [loggedIn]);

    const tone = toneOf(state.claimStatus);
    const statusTitle = t(`kugou.claim_status_${state.claimStatus.toLowerCase()}`);
    const statusDetail =
        state.claimMessage && state.claimMessage !== statusTitle ? state.claimMessage : '';
    const canClaim =
        loggedIn &&
        !needLogin &&
        state.claimStatus !== 'CLAIMED' &&
        state.claimStatus !== 'ALREADY_CLAIMED' &&
        state.claimStatus !== 'CHECKING';

    const handleRecheck = useCallback(async () => {
        if (busy) return;
        setBusy('check');
        try {
            const result = await kugouConcept.checkDailyVipStatus();
            if (kugouConcept.getState().status === 'SIGNED_IN') {
                try {
                    await kugouConcept.refreshAccount();
                } catch (error) {
                    showKugouApiError(error, t('kugou.load_failed'));
                }
            }
            if (result !== 'ERROR' && result !== 'NEED_LOGIN') {
                showToast(t('kugou.claim_result_rechecked'), { type: 'info' });
            }
        } catch (error) {
            showKugouApiError(error, t('kugou.claim_failed'));
        } finally {
            setBusy(null);
        }
    }, [busy, t]);

    const handleClaim = useCallback(async () => {
        if (busy) return;
        setBusy('claim');
        try {
            const result = await kugouConcept.claimDailyVip(true);
            if (result === 'CLAIMED' || result === 'ALREADY_CLAIMED') {
                showToast(t('kugou.claim_done'), { type: 'info' });
            } else if (result === 'NEED_OFFICIAL_APP') {
                showToast(t('kugou.claim_need_official_app'), { type: 'warn' });
            } else if (result === 'NEED_LOGIN') {
                showToast(t('kugou.claim_need_login'), { type: 'warn' });
            } else if (result === 'INELIGIBLE') {
                showToast(t('kugou.claim_ineligible'), { type: 'warn' });
            } else if (result === 'NOT_CLAIMED') {
                showToast(t('kugou.claim_status_not_claimed'), { type: 'warn' });
            } else if (result === 'ERROR') {
                showKugouApiError(
                    kugouConcept.getState().claimMessage || t('kugou.claim_failed'),
                    t('kugou.claim_failed'),
                );
            } else {
                showToast(t('kugou.claim_failed'), { type: 'warn' });
            }
        } catch (error) {
            showKugouApiError(error, t('kugou.claim_failed'));
        } finally {
            setBusy(null);
        }
    }, [busy, t]);

    const infoRows = useMemo(
        () => [
            {
                label: t('kugou.claim_result_day'),
                value: state.lastClaimDay || t('kugou.claim_result_never'),
            },
            {
                label: t('kugou.claim_result_checked_at'),
                value: formatTimestamp(state.lastClaimCheck, t('kugou.claim_result_never')),
            },
            {
                label: t('kugou.claim_result_claimed_at'),
                value: formatTimestamp(state.lastClaimAt, t('kugou.claim_result_never')),
            },
            {
                label: t('kugou.claim_result_trigger'),
                value: t(triggerLabelKey(state.lastClaimTrigger)),
            },
            {
                label: t('kugou.claim_result_auto_state'),
                value: state.autoClaimVip
                    ? t('kugou.claim_result_auto_on')
                    : t('kugou.claim_result_auto_off'),
            },
        ],
        [state, t],
    );

    return (
        <Modal
            open
            onClose={close}
            title={t('kugou.claim_result_title')}
            size="md"
            footer={
                showLogin ? (
                    <Button variant="primary" onClick={() => setShowLogin(false)}>
                        {t('kugou.claim_result_back')}
                    </Button>
                ) : (
                    <>
                        <Button variant="secondary" onClick={close} disabled={Boolean(busy)}>
                            {t('common.cancel')}
                        </Button>
                        {needLogin ? (
                            <Button
                                variant="primary"
                                icon={<LogIn size={15} />}
                                onClick={() => setShowLogin(true)}
                            >
                                {t('kugou.claim_result_relogin')}
                            </Button>
                        ) : (
                            <>
                                <Button
                                    variant="secondary"
                                    icon={<RefreshCw size={14} />}
                                    loading={busy === 'check'}
                                    disabled={busy === 'claim'}
                                    onClick={() => void handleRecheck()}
                                >
                                    {busy === 'check'
                                        ? t('kugou.claim_result_checking')
                                        : t('kugou.claim_result_recheck')}
                                </Button>
                                {canClaim && (
                                    <Button
                                        variant="primary"
                                        icon={<Gift size={15} />}
                                        loading={busy === 'claim'}
                                        disabled={busy === 'check'}
                                        onClick={() => void handleClaim()}
                                    >
                                        {busy === 'claim'
                                            ? t('kugou.claim_result_claiming')
                                            : t('kugou.claim_result_claim')}
                                    </Button>
                                )}
                            </>
                        )}
                    </>
                )
            }
        >
            <div className="kugou-claim-result-modal">
                {showLogin ? (
                    <div className="kugou-claim-result-modal__login">
                        <KugouLoginPanel compact onSuccess={() => setShowLogin(false)} />
                    </div>
                ) : (
                    <>
                        <div className="kugou-claim-result-modal__account">
                            <div className="kugou-claim-result-modal__avatar">
                                <User size={20} />
                            </div>
                            <div className="kugou-claim-result-modal__account-info">
                                <div className="kugou-claim-result-modal__account-name-row">
                                    <span className="kugou-claim-result-modal__account-name">
                                        {state.nickname || t('kugou.default_nickname')}
                                    </span>
                                    <span
                                        className={`kugou-claim-result-modal__auto-tag${
                                            state.autoClaimVip
                                                ? ' kugou-claim-result-modal__auto-tag--on'
                                                : ''
                                        }`}
                                    >
                                        {state.autoClaimVip
                                            ? t('kugou.claim_result_auto_on')
                                            : t('kugou.claim_result_auto_off')}
                                    </span>
                                </div>
                                <span className="kugou-claim-result-modal__uid">
                                    {t('kugou.claim_result_uid', {
                                        uid: state.userId || t('kugou.claim_result_none'),
                                    })}
                                </span>
                            </div>
                        </div>

                        <section
                            className={`kugou-claim-result-modal__status kugou-claim-result-modal__status--${tone}`}
                        >
                            <div
                                className="kugou-claim-result-modal__status-icon"
                                aria-hidden="true"
                            >
                                {tone === 'success' ? (
                                    <CheckCircle2 size={22} />
                                ) : tone === 'danger' ? (
                                    <AlertCircle size={22} />
                                ) : tone === 'warning' ? (
                                    <Clock3 size={22} />
                                ) : (
                                    <Info size={22} />
                                )}
                            </div>
                            <div className="kugou-claim-result-modal__status-content">
                                <span className="kugou-claim-result-modal__status-title">
                                    {statusTitle}
                                </span>
                                {statusDetail && (
                                    <span className="kugou-claim-result-modal__status-detail">
                                        {statusDetail}
                                    </span>
                                )}
                            </div>
                        </section>

                        <div className="kugou-claim-result-modal__grid">
                            {infoRows.map((row) => (
                                <div key={row.label} className="kugou-claim-result-modal__row">
                                    <span className="kugou-claim-result-modal__row-label">
                                        {row.label}
                                    </span>
                                    <span className="kugou-claim-result-modal__row-value">
                                        {row.value}
                                    </span>
                                </div>
                            ))}
                            <div className="kugou-claim-result-modal__row kugou-claim-result-modal__row--full">
                                <span className="kugou-claim-result-modal__row-label">
                                    {t('kugou.claim_result_vip')}
                                </span>
                                <span className="kugou-claim-result-modal__row-value">
                                    {state.vipDescription || t('kugou.vip_unknown')}
                                </span>
                            </div>
                        </div>

                        <p className="kugou-claim-result-modal__note">
                            {t('kugou.claim_result_dedup_note')}
                        </p>
                        <p className="kugou-claim-result-modal__note">{t('kugou.claim_note')}</p>
                    </>
                )}
            </div>
        </Modal>
    );
}
