/**
 * Rule definitions and HTML5 / SVG / MathML / Preact element metadata for htm-lint.
 */

export const RULE_IDS = {
	voidElementNotSelfClosed: 'htm/void-element-not-self-closed',
	uninterpolatedComponent: 'htm/uninterpolated-component',
	jsxCurlySyntax: 'htm/jsx-curly-syntax',
	jsxFragmentSyntax: 'htm/jsx-fragment-syntax',
	strayAttributeInterpolation: 'htm/stray-attribute-interpolation',
	spreadWhitespace: 'htm/spread-whitespace',
	unquotedAttrSlash: 'htm/unquoted-attr-slash',
	commentInterpolation: 'htm/comment-interpolation',
	missingClosingTag: 'htm/missing-closing-tag',
	mismatchedClosingTag: 'htm/mismatched-closing-tag',
	extraClosingTag: 'htm/extra-closing-tag',
	voidContent: 'htm/void-content',
	closeTagAttribute: 'htm/close-tag-attribute',
	duplicateAttribute: 'htm/duplicate-attribute',
	implicitTbody: 'htm/implicit-tbody',
	invalidTableStructure: 'htm/invalid-table-structure',
	invalidNesting: 'htm/invalid-nesting',
	invalidInteractiveNesting: 'htm/invalid-interactive-nesting',
	invalidRawOrOptionChildren: 'htm/invalid-raw-or-option-children',
	invalidElementName: 'htm/invalid-element-name',
	invalidElementParent: 'htm/invalid-element-parent',
	conflictingClassAttr: 'htm/conflicting-class-attr',
	stringEventHandler: 'htm/string-event-handler',
	dangerouslySetInnerHtmlWithChildren: 'htm/dangerously-set-inner-html-with-children',
}

export const ANOMALY_TO_RULE_ID = {
	'void-element-not-self-closed': RULE_IDS.voidElementNotSelfClosed,
	'jsx-curly-spread': RULE_IDS.jsxCurlySyntax,
	'jsx-curly-attr-value': RULE_IDS.jsxCurlySyntax,
	'jsx-curly-comment': RULE_IDS.jsxCurlySyntax,
	'jsx-fragment-syntax': RULE_IDS.jsxFragmentSyntax,
	'stray-attribute-interpolation': RULE_IDS.strayAttributeInterpolation,
	'spread-whitespace': RULE_IDS.spreadWhitespace,
	'unquoted-attr-slash': RULE_IDS.unquotedAttrSlash,
	'comment-interpolation': RULE_IDS.commentInterpolation,
	'missing-closing-tag': RULE_IDS.missingClosingTag,
	'mismatched-closing-tag': RULE_IDS.mismatchedClosingTag,
	'extra-closing-tag': RULE_IDS.extraClosingTag,
	'void-content': RULE_IDS.voidContent,
	'close-tag-attribute': RULE_IDS.closeTagAttribute,
}

export const KNOWN_HTML_TAGS = new Set(
	`a abbr address area article aside audio b base bdi bdo blockquote body br button canvas caption cite code col colgroup data datalist dd del details dfn dialog div dl dt em embed fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hgroup hr html i iframe img input ins kbd label legend li link main map mark math menu meta meter nav noscript object ol optgroup option output p param picture pre progress q rp rt ruby s samp script search section select slot small source span strong style sub summary sup svg table tbody td template textarea tfoot th thead time title tr track u ul var video wbr`.split(
		' ',
	),
)

export const KNOWN_SVG_TAGS = new Set(
	`a animate animateMotion animateTransform circle clipPath defs desc discard ellipse feBlend feColorMatrix feComponentTransfer feComposite feConvolveMatrix feDiffuseLighting feDisplacementMap feDistantLight feDropShadow feFlood feFuncA feFuncB feFuncG feFuncR feGaussianBlur feImage feMerge feMergeNode feMorphology feOffset fePointLight feSpecularLighting feSpotLight feTile feTurbulence filter foreignObject g image line linearGradient marker mask metadata mpath path pattern polygon polyline radialGradient rect script set stop style svg switch symbol text textPath title tspan use view`.split(
		' ',
	),
)

export const KNOWN_MATHML_TAGS = new Set(
	`annotation annotation-xml maction math merror mfrac mi mmultiscripts mn mo mover mpadded mphantom mprescripts mroot mrow ms mspace msqrt mstyle msub mmsubsup msup mtable mtd mtext mtr munder munderover semantics`.split(
		' ',
	),
)

// Elements that cannot appear inside <p> because browser HTML parsing auto-closes <p>
export const P_DISALLOWED_DESCENDANT_TAGS = new Set([
	'address',
	'article',
	'aside',
	'blockquote',
	'details',
	'dialog',
	'div',
	'dl',
	'fieldset',
	'figcaption',
	'figure',
	'footer',
	'form',
	'h1',
	'h2',
	'h3',
	'h4',
	'h5',
	'h6',
	'header',
	'hgroup',
	'hr',
	'main',
	'menu',
	'nav',
	'ol',
	'p',
	'pre',
	'search',
	'section',
	'table',
	'ul',
])

// Strict direct-child allowlists in HTML5
export const STRICT_CHILD_ALLOWLISTS = new Map(
	Object.entries({
		colgroup: 'col template',
		datalist: 'option script template',
		dl: 'dt dd div script template',
		head: 'base link meta noscript script style template title',
		html: 'head body',
		ol: 'li script template',
		optgroup: 'option script template',
		picture: 'source img script template',
		select: 'option optgroup hr script template',
		table: 'caption colgroup thead tbody tfoot tr script template',
		tbody: 'tr script template',
		tfoot: 'tr script template',
		thead: 'tr script template',
		tr: 'td th script template',
		ul: 'li script template',
	}).map(([tag, children]) => [tag, new Set(children.split(' '))]),
)

export const TABLE_CONTAINER_TAGS = new Set(['table', 'thead', 'tbody', 'tfoot', 'tr', 'colgroup'])

// Interactive elements disallowed inside <a> or <button>
export const INTERACTIVE_CHILD_TAGS = new Set([
	'a',
	'button',
	'details',
	'embed',
	'iframe',
	'input',
	'label',
	'select',
	'textarea',
])

// Elements whose content model in HTML does not permit nested HTML elements
export const NO_ELEMENT_CHILDREN_TAGS = new Set(['option', 'textarea'])

// Common DOM / Preact event handler names (lowercased, without "on" prefix)
export const KNOWN_DOM_EVENTS = new Set(
	`abort animationcancel animationend animationiteration animationstart auxclick beforeinput blur cancel canplay canplaythrough change click close compositionend compositionstart compositionupdate contextmenu copy cuechange cut dblclick drag dragend dragenter dragleave dragover dragstart drop durationchange emptied ended error focus focusin focusout formdata gotpointercapture input invalid keydown keypress keyup load loadeddata loadedmetadata loadstart lostpointercapture mousedown mouseenter mouseleave mousemove mouseout mouseover mouseup paste pause play playing pointercancel pointerdown pointerenter pointerleave pointermove pointerout pointerover pointerup progress ratechange reset resize scroll scrollend search seeked seeking select selectionchange selectstart stalled submit suspend timeupdate toggle touchcancel touchend touchmove touchstart transitioncancel transitionend transitionrun transitionstart volumechange waiting wheel`.split(
		' ',
	),
)
