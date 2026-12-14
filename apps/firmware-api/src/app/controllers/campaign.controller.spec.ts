import { CampaignService } from '../services/campaign.service';
import { CampaignController } from './campaign.controller';

describe('CampaignController', () => {
  const campaignService = {
    cancelCampaign: jest.fn(),
    rollbackFailedDevices: jest.fn(),
    retryFailedDevices: jest.fn(),
  };
  const controller = new CampaignController(campaignService as unknown as CampaignService);

  beforeEach(() => jest.clearAllMocks());

  // A POST without a JSON body reaches the controller with an undefined body.
  it('accepts cancel, rollback and retry requests sent without a body', async () => {
    const noBody = undefined as never;

    await controller.cancel('cmp-1', noBody);
    await controller.rollback('cmp-1', noBody);
    await controller.retry('cmp-1', noBody);

    // No actor: the service records the signed-in user from the request context.
    expect(campaignService.cancelCampaign).toHaveBeenCalledWith('cmp-1', undefined, undefined);
    expect(campaignService.rollbackFailedDevices).toHaveBeenCalledWith('cmp-1', undefined);
    expect(campaignService.retryFailedDevices).toHaveBeenCalledWith('cmp-1', { deviceIds: [] });
  });
});
