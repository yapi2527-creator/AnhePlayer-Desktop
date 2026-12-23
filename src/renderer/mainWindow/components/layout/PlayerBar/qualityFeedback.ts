import { formatLxFailureMessage } from '@infra/pluginManager/common/lxFailureText';
import type { TrackSwitchResult } from '@renderer/mainWindow/core/trackPlayer';

type Translate = (key: string, options?: Record<string, unknown>) => string;

export interface SwitchToastMessage {
    title: string;
    description?: string;
    type: 'info' | 'warn';
    duration?: number;
}

export type QualityLabelVariant = 'default' | 'kugou';

function qualityLabel(
    quality: IMusic.IQualityKey | undefined,
    t: Translate,
    variant: QualityLabelVariant = 'default',
): string | undefined {
    if (!quality) return undefined;
    return variant === 'kugou' ? t(`quality.kugou_${quality}`) : t(`quality.${quality}`);
}

function resolveFailureDescription(result: TrackSwitchResult, t: Translate): string {
    return formatLxFailureMessage(result.failure, t) ?? t('quality.resolve_failed');
}

function startFailureDescription(result: TrackSwitchResult, t: Translate): string {
    if (result.rollback === 'paused' || result.rollback === 'cleared') {
        return t('playback.rollback_failed');
    }
    return t('playback.start_failed');
}

function stopped(result: TrackSwitchResult): boolean {
    return (
        result.reason === 'rollback-failed' ||
        result.rollback === 'paused' ||
        result.rollback === 'cleared'
    );
}

/** 手动切换本曲音质失败的提示文案；失败原因与回滚结果都明确展示。 */
export function describeQualitySwitchFailure(
    result: TrackSwitchResult,
    requested: IMusic.IQualityKey,
    t: Translate,
    variant: QualityLabelVariant = 'default',
): SwitchToastMessage {
    switch (result.reason) {
        case 'busy':
            return { title: t('playback.switch_busy'), type: 'warn' };
        case 'invalid':
            return { title: t('playback.switch_invalid'), type: 'warn' };
        case 'blocked':
            return { title: t('playback.autoplay_blocked'), type: 'warn' };
        case 'quality-unavailable': {
            const resolved = qualityLabel(result.resolvedQuality, t, variant);
            return {
                title: t('quality.quality_unavailable', {
                    quality: qualityLabel(requested, t, variant) ?? requested,
                }),
                description: resolved
                    ? t('quality.quality_only_resolved', { resolved })
                    : undefined,
                type: 'warn',
            };
        }
        case 'start-failed':
        case 'rollback-failed':
            return {
                title: t(
                    stopped(result)
                        ? 'quality.switch_failed_stopped'
                        : 'quality.switch_failed_kept',
                ),
                description: startFailureDescription(result, t),
                type: 'warn',
            };
        case 'resolve-failed':
        default:
            return {
                title: t('quality.switch_failed_kept'),
                description: resolveFailureDescription(result, t),
                type: 'warn',
            };
    }
}

/** 手动换源失败的提示文案。 */
export function describeSourceSwitchFailure(
    result: TrackSwitchResult,
    t: Translate,
): SwitchToastMessage {
    switch (result.reason) {
        case 'busy':
            return { title: t('playback.switch_busy'), type: 'warn' };
        case 'invalid':
            return { title: t('playback.switch_invalid'), type: 'warn' };
        case 'blocked':
            return { title: t('playback.autoplay_blocked'), type: 'warn' };
        case 'start-failed':
        case 'rollback-failed':
            return {
                title: t(
                    stopped(result)
                        ? 'playback.source_switch_failed_stopped'
                        : 'playback.source_switch_failed',
                ),
                description: startFailureDescription(result, t),
                type: 'warn',
            };
        case 'resolve-failed':
        default:
            return {
                title: t('playback.source_switch_failed'),
                description: resolveFailureDescription(result, t),
                type: 'warn',
            };
    }
}

export function describeQualitySwitchSuccess(
    result: TrackSwitchResult,
    requested: IMusic.IQualityKey,
    t: Translate,
    variant: QualityLabelVariant = 'default',
): SwitchToastMessage {
    const resolved = qualityLabel(result.resolvedQuality ?? requested, t, variant) ?? requested;
    return {
        title: t('quality.switched', { quality: resolved }),
        type: 'info',
        duration: 2000,
    };
}

export function describeSourceSwitchSuccess(
    result: TrackSwitchResult,
    platformLabel: string,
    t: Translate,
): SwitchToastMessage {
    const requested = qualityLabel(result.requestedQuality, t);
    const resolved = qualityLabel(result.resolvedQuality, t);
    const description =
        requested && resolved && result.requestedQuality !== result.resolvedQuality
            ? t('playback.source_switched_quality', { requested, resolved })
            : undefined;
    return {
        title: t('playback.source_switched', { platform: platformLabel }),
        description,
        type: 'info',
        duration: 2400,
    };
}
