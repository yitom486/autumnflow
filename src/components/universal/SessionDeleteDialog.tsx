import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

interface SessionDeleteDialogProps {
  title: string;
  hasExternalRecord: boolean;
  externalDeleteDisabledReason?: string;
  onClose: () => void;
  onDelete: (deleteRemote: boolean) => Promise<void>;
}

export function SessionDeleteDialog({
  title,
  hasExternalRecord,
  externalDeleteDisabledReason,
  onClose,
  onDelete,
}: SessionDeleteDialogProps) {
  const inFlight = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(deleteRemote: boolean) {
    if (inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    try {
      await onDelete(deleteRemote);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除失败，请重试。");
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !inFlight.current) onClose(); }}>
      <DialogContent showCloseButton={false} className="sm:max-w-lg" aria-busy={submitting}>
        <DialogHeader>
          <DialogTitle>确认删除会话</DialogTitle>
          <DialogDescription className="break-words">
            将从秋水移除「{title}」。仅从秋水移除会保留智能体的外部记录；同时删除外部记录不可撤销。
          </DialogDescription>
        </DialogHeader>
        {hasExternalRecord && externalDeleteDisabledReason && (
          <p className="text-xs text-muted-foreground">{externalDeleteDisabledReason}</p>
        )}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="ghost" disabled={submitting} onClick={onClose}>取消</Button>
          <Button variant="outline" disabled={submitting} onClick={() => void submit(false)}>仅从秋水移除</Button>
          {hasExternalRecord && (
            <Button variant="destructive" disabled={submitting || Boolean(externalDeleteDisabledReason)} onClick={() => void submit(true)}>
              同时删除外部记录
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
