import React from "react";
import { useTranslations } from "use-intl";
import { Maximize2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  Button,
} from "@actioneditor/ui";

interface AspectRatioMatchDialogProps {
  isOpen: boolean;
  videoWidth: number;
  videoHeight: number;
  currentWidth: number;
  currentHeight: number;
  onConfirm: () => void;
  onCancel: () => void;
}

export const AspectRatioMatchDialog: React.FC<AspectRatioMatchDialogProps> = ({
  isOpen,
  videoWidth,
  videoHeight,
  currentWidth,
  currentHeight,
  onConfirm,
  onCancel,
}) => {
  const t = useTranslations("editorDialogs.aspectRatioMatchDialog");
  const videoAspect = (videoWidth / videoHeight).toFixed(2);
  const currentAspect = (currentWidth / currentHeight).toFixed(2);

  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && onCancel()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-lg bg-primary/10 flex items-center justify-center">
              <Maximize2 size={20} className="text-primary" />
            </div>
            <div>
              <DialogTitle>{t("title")}</DialogTitle>
              <DialogDescription className="mt-1">
                {t("description")}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <div className="space-y-4 py-4">
          <div className="space-y-3">
            <div className="flex items-center justify-between p-3 rounded-lg bg-background-tertiary">
              <div>
                <div className="text-1 text-text-tertiary mb-1">
                  {t("videoDimensions")}
                </div>
                <div className="text-2 font-medium text-text-primary">
                  {videoWidth} × {videoHeight}
                </div>
                <div className="text-1 text-text-tertiary mt-0.5">
                  {t("aspectRatio", { ratio: videoAspect })}
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between p-3 rounded-lg bg-background-tertiary/50 border border-border/50">
              <div>
                <div className="text-1 text-text-tertiary mb-1">
                  {t("currentTemplate")}
                </div>
                <div className="text-2 font-medium text-text-primary">
                  {currentWidth} × {currentHeight}
                </div>
                <div className="text-1 text-text-tertiary mt-0.5">
                  {t("aspectRatio", { ratio: currentAspect })}
                </div>
              </div>
            </div>
          </div>

          <p className="text-1 text-text-tertiary">
            {t("advice")}
          </p>
        </div>

        <div className="flex gap-3">
          <Button variant="outline" className="flex-1" onClick={onCancel}>
            {t("keepCurrent")}
          </Button>
          <Button className="flex-1" onClick={onConfirm}>
            {t("matchVideo")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
};
