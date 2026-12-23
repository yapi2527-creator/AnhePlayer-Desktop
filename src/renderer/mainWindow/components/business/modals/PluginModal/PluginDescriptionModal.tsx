import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getPlatformLabel } from '@common/platformLabel';
import systemUtil from '@infra/systemUtil/renderer';
import Modal from '@renderer/mainWindow/components/ui/Modal';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import './index.scss';

interface PluginDescriptionModalProps {
    close: () => void;
    plugin: IPlugin.IPluginDelegate;
}

async function renderDescription(text: string) {
    const [{ Marked }, { default: DOMPurify }] = await Promise.all([
        import('marked'),
        import('dompurify'),
    ]);
    // 局部 marked 实例，避免污染全局单例。
    const marked = new Marked({ breaks: true, gfm: true });
    const renderer = new marked.Renderer();
    renderer.link = ({ href, text }) => `<a href="${href}" rel="noopener noreferrer">${text}</a>`;
    marked.setOptions({ renderer });
    return DOMPurify.sanitize(marked.parse(text, { async: false }));
}

/**
 * PluginDescriptionModal — 插件说明弹窗
 *
 * 使用 marked 解析 Markdown，DOMPurify 消毒 HTML，防止 XSS。
 */
export default function PluginDescriptionModal({ close, plugin }: PluginDescriptionModalProps) {
    const { t } = useTranslation();

    const description = plugin.description;
    const [rendered, setRendered] = useState<{ text: string; html: string }>();
    useEffect(() => {
        if (!description) return;
        let cancelled = false;
        void renderDescription(description)
            .then((html) => {
                if (!cancelled) setRendered({ text: description, html });
            })
            .catch(() => {
                // 加载或解析失败时保留 React 转义的纯文本。
            });
        return () => {
            cancelled = true;
        };
    }, [description]);

    /** 事件委托：拦截 markdown 内所有 <a> 点击，用系统浏览器打开 */
    const handleMarkdownClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
        const anchor = (e.target as HTMLElement).closest('a');
        if (!anchor) return;
        e.preventDefault();
        const href = anchor.getAttribute('href');
        if (href) {
            systemUtil.openExternal(href);
        }
    }, []);

    return (
        <Modal
            open
            onClose={close}
            title={`${t('plugin.plugin_description')} · ${getPlatformLabel(plugin.lxSourceKey || plugin.platform)}`}
            size="lg"
            footer={
                <Button variant="secondary" onClick={close}>
                    {t('common.confirm')}
                </Button>
            }
        >
            {description && rendered?.text === description ? (
                <div
                    className="plugin-modal__markdown"
                    onClick={handleMarkdownClick}
                    dangerouslySetInnerHTML={{ __html: rendered.html }}
                />
            ) : (
                <p className="plugin-modal__muted-text">
                    {description || t('plugin.no_description')}
                </p>
            )}
        </Modal>
    );
}
