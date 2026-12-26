/** Browser bundle entry for editor-modal-in-dialog.spec.ts: Share voice opened from inside a dialog, as Generate > Voice does. The spec answers the routes. */

import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { Dialog, DialogContent, DialogTitle } from "@actioneditor/ui";
import messages from "../../lib/i18n/messages/en";
import { ClonedVoiceShareModal } from "../../packages/actioneditor-editor/editor/inspector/ClonedVoiceShareModal";

const h = React.createElement;

function Harness() {
	const [dialog, setDialog] = useState(true);
	const [share, setShare] = useState(false);
	return h(
		Dialog,
		{ open: dialog, onOpenChange: setDialog },
		h(
			DialogContent,
			{ "aria-describedby": undefined },
			h(DialogTitle, null, "Voices"),
			h("button", { type: "button", onClick: () => setShare(true) }, "Open share"),
			share ? h(ClonedVoiceShareModal, { voiceUuid: "v1", voiceName: "Ada", onClose: () => setShare(false) }) : null,
		),
	);
}

const host = document.createElement("div");
document.body.appendChild(host);
createRoot(host).render(
	h(IntlProvider, { locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>, h(Harness)),
);
