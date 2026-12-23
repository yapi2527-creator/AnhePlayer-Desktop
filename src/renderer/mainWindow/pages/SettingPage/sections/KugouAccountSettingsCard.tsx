import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ClipboardList, LogIn, LogOut, RefreshCw, Gift } from 'lucide-react';
import { SettingsCard } from '../components/SettingsCard';
import { SettingRow } from '../components/SettingRow';
import { Toggle } from '@renderer/mainWindow/components/ui/Toggle';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import { Select } from '@renderer/mainWindow/components/ui/Select';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import { showModal } from '@renderer/mainWindow/components/ui/Modal/modalManager';
import { KugouLoginPanel } from '@renderer/mainWindow/components/kugou/KugouLoginPanel';
import {
    errorMessage,
    showKugouApiError,
} from '@renderer/mainWindow/components/kugou/errorFeedback';
import kugouConcept, { useKugouAccountState } from '@infra/kugouAccount/renderer';
import type { KugouPlaybackQuality } from '@infra/kugouAccount/common/types';
import './KugouAccountSettingsCard.scss';

export function KugouAccountSettingsCard() {
    const { t } = useTranslation();
    const state = useKugouAccountState();
    const loggedIn = state.status === 'SIGNED_IN';
    const [showLogin, setShowLogin] = useState(false);
    const [loggingOut, setLoggingOut] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [claiming, setClaiming] = useState(false);
    const [quality, setQuality] = useState<KugouPlaybackQuality>(() =>
        kugouConcept.getPlaybackQuality(),
    );

    useEffect(() => {
        if (loggedIn) setShowLogin(false);
    }, [loggedIn]);

    const handleLogout = useCallback(async () => {
        if (loggingOut) return;
        setLoggingOut(true);
        try {
            await kugouConcept.logout();
            showToast(t('kugou.logout_success'), { type: 'info' });
        } catch (error) {
            showToast(errorMessage(error, t('kugou.logout_failed')), { type: 'warn' });
        } finally {
            setLoggingOut(false);
        }
    }, [loggingOut, t]);

    const handleRefresh = useCallback(async () => {
        if (refreshing) return;
        setRefreshing(true);
        try {
            await kugouConcept.refreshAccount();
            showToast(t('kugou.account_refreshed'), { type: 'info' });
        } catch (error) {
            showKugouApiError(error, t('kugou.load_failed'));
        } finally {
            setRefreshing(false);
        }
    }, [refreshing, t]);

    const handleClaim = useCallback(async () => {
        if (claiming) return;
        setClaiming(true);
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
            setClaiming(false);
        }
    }, [claiming, t]);

    const qualityOptions = [
        { value: '128k', label: t('kugou.quality_128k') },
        { value: '320k', label: t('kugou.quality_320k') },
        { value: 'flac', label: t('kugou.quality_flac') },
    ];

    const accountLabel = loggedIn
        ? state.nickname || t('kugou.default_nickname')
        : state.status === 'EXPIRED'
          ? t('kugou.session_expired')
          : state.status === 'RESTORING'
            ? t('kugou.account_restoring')
            : t('kugou.not_logged_in');

    const accountDescription = loggedIn
        ? state.vipDescription || t('kugou.vip_unknown')
        : state.error || t('kugou.account_desc');

    const claimStatusLabel = t(`kugou.claim_status_${state.claimStatus.toLowerCase()}`);

    return (
        <SettingsCard
            title={t('settings.extensions.kugou_account')}
            subtitle={t('settings.extensions.kugou_account_subtitle')}
        >
            <SettingRow
                label={accountLabel}
                description={accountDescription}
                control={
                    loggedIn ? (
                        <div className="c-kugou-settings__actions">
                            <Button
                                variant="secondary"
                                size="sm"
                                icon={<RefreshCw size={14} />}
                                loading={refreshing}
                                onClick={() => void handleRefresh()}
                            >
                                {t('kugou.refresh')}
                            </Button>
                            <Button
                                variant="secondary"
                                size="sm"
                                icon={<LogOut size={14} />}
                                loading={loggingOut}
                                onClick={() => void handleLogout()}
                            >
                                {t('kugou.logout')}
                            </Button>
                        </div>
                    ) : (
                        <Button
                            variant="primary"
                            size="sm"
                            icon={<LogIn size={14} />}
                            onClick={() => setShowLogin((value) => !value)}
                        >
                            {t('kugou.login')}
                        </Button>
                    )
                }
            />
            {!loggedIn && showLogin && (
                <div className="c-kugou-settings__login">
                    <KugouLoginPanel compact onSuccess={() => setShowLogin(false)} />
                </div>
            )}
            <SettingRow
                label={t('kugou.quality_label')}
                description={t('kugou.quality_desc')}
                control={
                    <Select
                        value={quality}
                        options={qualityOptions}
                        onChange={(value) => {
                            const next = value as KugouPlaybackQuality;
                            setQuality(next);
                            void kugouConcept.setPlaybackQuality(next);
                        }}
                    />
                }
            />
            <SettingRow
                label={t('kugou.auto_claim_label')}
                description={t('kugou.auto_claim_desc')}
                control={
                    <Toggle
                        checked={state.autoClaimVip}
                        onChange={(enabled) => kugouConcept.setAutoClaimVip(enabled)}
                        aria-label={t('kugou.auto_claim_label')}
                    />
                }
            />
            <SettingRow
                label={t('kugou.claim_label')}
                description={state.claimMessage || claimStatusLabel}
                control={
                    loggedIn ? (
                        <div className="c-kugou-settings__actions">
                            <Button
                                variant="secondary"
                                size="sm"
                                icon={<Gift size={14} />}
                                loading={claiming || state.claimStatus === 'CHECKING'}
                                onClick={() => void handleClaim()}
                            >
                                {t('kugou.claim_action')}
                            </Button>
                            <Button
                                variant="secondary"
                                size="sm"
                                icon={<ClipboardList size={14} />}
                                onClick={() => showModal('KugouClaimResultModal')}
                            >
                                {t('kugou.claim_result_view')}
                            </Button>
                        </div>
                    ) : (
                        <Button variant="secondary" size="sm" icon={<Gift size={14} />} disabled>
                            {t('kugou.claim_action')}
                        </Button>
                    )
                }
            />
            <p className="c-kugou-settings__note">{t('kugou.claim_note')}</p>
        </SettingsCard>
    );
}
