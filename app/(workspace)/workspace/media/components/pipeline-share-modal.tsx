"use client";

import { EntityShareDialog } from "@/packages/actioneditor-editor/editor/EntityShareDialog";

export function PipelineShareModal({
	pipelineId,
	pipelineName,
	onClose,
}: {
	pipelineId: string;
	pipelineName: string;
	onClose: () => void;
}) {
	return (
		<EntityShareDialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			kind="pipeline"
			entityId={pipelineId}
			entityName={pipelineName}
			isOwner
		/>
	);
}
