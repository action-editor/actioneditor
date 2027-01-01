/**
 * Whether an order is about a title, or about a clip, a picture or a sound. For text without accents (`plain`).
 */

export const A_TEXT = /\b(?:titles?|headings?|headlines?|texts?|titul\w*|texto?s?|testi|testo|encabezado\w*|titre\w*|textes?|titol\w*)\b|शीर्षक|टाइटल|टेक्स्ट|タイトル|見出し|テキスト|标题|標題|文本|文字/;
/** A clip, a picture, a sound. "Until the end of the video" names none. */
export const NO_TEXT = new RegExp(
	`\\b(?:${[
		"clips?|clipes?|footage|videos|(?:first|second|third|last|next) video|pictures?|photos?|images?|shots?|scenes?|sounds?|music|audio|voice|song|noise|logo|person|face",
		"imagen(?:es)?|fotos?|escenas?|sonidos?|musica|voz|cancion|images?|plans?|scenes?|son|musique|voix|immagin[ie]|scen[ae]|suon[oi]|voce|imagem|imagens|cenas?|som",
	].join("|")})\\b|क्लिप|तस्वीर|फोटो|चित्र|आवाज|संगीत|クリップ|画像|写真|映像|音|声|片段|剪辑|剪輯|图片|圖片|照片|画面|畫面|声音|聲音|音乐|音樂`,
);
