import i18n from '@infra/i18n/renderer';
import { showModal } from '../ui/Modal/modalManager';

export function errorMessage(error: unknown, fallback: string): string {
    if (error instanceof Error && error.message) return error.message;
    if (typeof error === 'string' && error) return error;
    return fallback;
}

export function showKugouApiError(error: unknown, fallback?: string): void {
    const detail = errorMessage(error, fallback || i18n.t('kugou.api_error_message'));
    showModal('KugouApiErrorModal', {
        title: i18n.t('kugou.api_error_title'),
        message: i18n.t('kugou.api_error_message'),
        detail,
    });
}
