import PptxModule from "pptxgenjs";

/**
 * The PowerPoint writer's class. A bundler hands the class as the default
 * import; Node hands the package's module object, with the class under
 * `default`. Both are taken here.
 */
const PptxGenJS: typeof PptxModule = (PptxModule as unknown as { default?: typeof PptxModule }).default ?? PptxModule;

export default PptxGenJS;
