import { AbilityConstant, UIAbility, Want } from '@kit.AbilityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { updateManager } from '@kit.AppGalleryKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { window } from '@kit.ArkUI';

const DOMAIN = 0x0000;
const TAG = 'Wallet';

export default class EntryAbility extends UIAbility {
  private updateChecked = false;

  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    hilog.info(DOMAIN, TAG, 'Wallet ability created');
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    windowStage.loadContent('pages/Index', (error) => {
      if (error.code) {
        hilog.error(DOMAIN, TAG, 'Failed to load content: %{public}s', JSON.stringify(error));
      }
    });
  }

  onForeground(): void {
    if (this.updateChecked) return;
    this.updateChecked = true;
    updateManager.checkAppUpdate(this.context).then((result) => {
      if (result.updateAvailable === updateManager.UpdateAvailableCode.LATER_VERSION_EXIST) {
        return updateManager.showUpdateDialog(this.context);
      }
      return undefined;
    }).catch((error: BusinessError) => {
      hilog.info(DOMAIN, TAG, 'AppGallery update check unavailable: %{public}s', error.message);
    });
  }

  onDestroy(): void {
    hilog.info(DOMAIN, TAG, 'Wallet ability destroyed');
  }
}
