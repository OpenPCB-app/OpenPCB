declare module "troika-three-text" {
  export function configureTextBuilder(config: {
    readonly defaultFontURL?: string;
  }): void;

  export class Text {
    text: string;
    sync(callback?: () => void): void;
  }
}
