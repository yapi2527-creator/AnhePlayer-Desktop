import type { LxFailure } from './lxRuntime';

type Translate = (key: string, options?: Record<string, unknown>) => string;

/**
 * 把脱敏后的取流失败原因映射为用户可读文案。
 * 音源可用性检测与播放栏的切音质/换源失败提示共用同一套文案，避免两处口径漂移。
 */
export function formatLxFailureMessage(
    failure: LxFailure | undefined,
    t: Translate,
    stage: 'search' | 'resolve' | 'probe' = 'resolve',
): string | undefined {
    if (!failure) return undefined;
    switch (failure.code) {
        case 'http-status':
            return failure.status
                ? t('plugin.source_check_http_status', { status: failure.status })
                : t('plugin.source_check_failed');
        case 'timeout':
            return t('plugin.source_check_timeout');
        case 'tls':
            return t('plugin.source_check_certificate');
        case 'network':
            return t('plugin.source_check_network');
        case 'no-url':
            return t('plugin.source_check_no_url');
        case 'unsupported-quality':
            return t('plugin.source_check_no_quality');
        case 'response-too-large':
            return t('plugin.source_check_response_too_large');
        case 'empty-response':
        case 'invalid-response':
            return t(
                stage === 'probe'
                    ? 'plugin.source_check_not_audio'
                    : 'plugin.source_check_invalid_response',
            );
        case 'script-callback':
        case 'script-error':
            return t('plugin.source_check_script_error');
        default:
            return t('plugin.source_check_failed');
    }
}
