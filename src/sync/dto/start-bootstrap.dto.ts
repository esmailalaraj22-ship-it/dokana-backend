import { IsInt, IsUUID } from 'class-validator';

export class StartBootstrapDto {
  @IsInt()
  bootstrapVersion!: number;

  @IsUUID()
  licenseId!: string;
}
