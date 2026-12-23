import { CircleAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import Modal from '@renderer/mainWindow/components/ui/Modal';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import './index.scss';

export interface KugouApiErrorModalProps {
    close: () => void;
    title: string;
    message: string;
    detail?: string;
}

export default function KugouApiErrorModal({
    close,
    title,
    message,
    detail,
}: KugouApiErrorModalProps) {
    const { t } = useTranslation();
    return (
        <Modal
            open
            onClose={close}
            title={title}
            size="sm"
            footer={
                <Button variant="primary" onClick={close}>
                    {t('kugou.api_error_confirm')}
                </Button>
            }
        >
            <div className="kugou-api-error-modal">
                <div className="kugou-api-error-modal__icon" aria-hidden="true">
                    <CircleAlert size={20} />
                </div>
                <div className="kugou-api-error-modal__content">
                    <p className="kugou-api-error-modal__message">{message}</p>
                    {detail && <p className="kugou-api-error-modal__detail">{detail}</p>}
                </div>
            </div>
        </Modal>
    );
}
